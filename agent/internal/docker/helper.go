package docker

import (
	"archive/tar"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"syscall"
)

// Volumes can only be reached through a container. A helper container is made from an image that is there already, has
// no network and mounts the volumes under helperRoot. To replace their content it runs this agent's own program.

const (
	helperLabel  = "dockeruc.helper"
	helperRoot   = "/v"
	helperBinary = "dockeruc-helper"
	// stagedDir holds restored data inside the volume until the swap, replacedDir what was there before.
	stagedDir   = ".dockeruc-restore"
	replacedDir = ".dockeruc-replaced"
)

// helperEdit is a helper that can write but is never started.
const helperEdit = "edit"

// Modes of the program inside a helper container.
const (
	HelperClean = "helper-clean"
	HelperSwap  = "helper-swap"
	// HelperCopy copies databases and cannot write to the volumes.
	HelperCopy = "helper-copy"
)

// RunHelper is the program of a helper container.
func RunHelper(mode string) error {
	if mode == HelperCopy {
		return copyDatabases(helperRoot, copiesRoot)
	}
	return runHelper(helperRoot, mode)
}

// IsHelperMode reports whether an argument asks for the program of a helper container.
func IsHelperMode(mode string) bool {
	return slices.Contains([]string{HelperClean, HelperSwap, HelperCopy}, mode)
}

func runHelper(root, mode string) error {
	dirs, err := filepath.Glob(filepath.Join(root, "*"))
	if err != nil {
		return err
	}
	if mode == HelperSwap {
		for i, dir := range dirs {
			if err := swapIn(dir); err != nil {
				// All volumes belong together, so none keeps the restored data.
				for _, done := range dirs[:i+1] {
					err = errors.Join(err, swapBack(done))
				}
				return err
			}
		}
	}
	for _, dir := range dirs {
		staged, replaced := filepath.Join(dir, stagedDir), filepath.Join(dir, replacedDir)
		if err := errors.Join(os.RemoveAll(staged), os.RemoveAll(replaced)); err != nil {
			return err
		}
	}
	return nil
}

func moveAll(from, to string) error {
	entries, err := os.ReadDir(from)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		if entry.Name() == stagedDir || entry.Name() == replacedDir {
			continue
		}
		if err := os.Rename(filepath.Join(from, entry.Name()), filepath.Join(to, entry.Name())); err != nil {
			return err
		}
	}
	return nil
}

// copyOwner gives a directory the owner and mode of another.
func copyOwner(from, to string) error {
	info, err := os.Stat(from)
	if err != nil {
		return err
	}
	if stat, ok := info.Sys().(*syscall.Stat_t); ok {
		if err := os.Chown(to, int(stat.Uid), int(stat.Gid)); err != nil {
			return err
		}
	}
	return os.Chmod(to, info.Mode())
}

func swapIn(dir string) error {
	staged, replaced := filepath.Join(dir, stagedDir), filepath.Join(dir, replacedDir)
	if _, err := os.Stat(staged); err != nil {
		return err
	}
	if err := os.Mkdir(replaced, 0o700); err != nil {
		return err
	}
	if err := copyOwner(dir, replaced); err != nil {
		return err
	}
	if err := moveAll(dir, replaced); err != nil {
		return err
	}
	if err := moveAll(staged, dir); err != nil {
		return err
	}
	return copyOwner(staged, dir)
}

func swapBack(dir string) error {
	staged, replaced := filepath.Join(dir, stagedDir), filepath.Join(dir, replacedDir)
	if _, err := os.Stat(replaced); errors.Is(err, os.ErrNotExist) {
		return nil
	}
	// What was restored so far moves away first, so it cannot be in the way.
	return errors.Join(moveBack(dir, staged, replaced), copyOwner(replaced, dir))
}

func moveBack(dir, staged, replaced string) error {
	entries, err := os.ReadDir(replaced)
	if err != nil {
		return err
	}
	_ = os.MkdirAll(staged, 0o700)
	for _, entry := range entries {
		target := filepath.Join(dir, entry.Name())
		if _, err := os.Lstat(target); err == nil {
			if err := os.Rename(target, filepath.Join(staged, entry.Name())); err != nil {
				return err
			}
		}
	}
	return moveAll(replaced, dir)
}

// executable is the agent's own program, which is statically linked and so runs in any image.
var executable = os.Executable

// createHelper makes a helper container. With a mode it is ready to be started, and can write unless it only copies.
func (c *Client) createHelper(ctx context.Context, imageID string, sources []Source, mode string) (string, error) {
	mounts := []object{}
	readOnly := mode == "" || mode == HelperCopy
	for i, source := range sources {
		target := helperRoot + "/" + strconv.Itoa(i)
		m := object{"Type": "bind", "Source": source.Name, "Target": target, "ReadOnly": readOnly}
		if source.Kind == kindVolume {
			m["Type"], m["VolumeOptions"] = "volume", object{"NoCopy": true}
		}
		mounts = append(mounts, m)
	}
	body := object{
		"Image":       imageID,
		"Entrypoint":  []string{"/" + helperBinary},
		"Cmd":         []string{mode},
		"User":        "0",
		"WorkingDir":  "/",
		"Labels":      object{helperLabel: "1"},
		"Healthcheck": object{"Test": []string{"NONE"}},
		"HostConfig":  object{"Mounts": mounts, "NetworkMode": "none", "SecurityOpt": []string{"label=disable"}},
	}
	var created struct {
		ID string `json:"Id"`
	}
	if err := c.sendJSON(ctx, "/containers/create", body, &created); err != nil {
		return "", fmt.Errorf("could not open the volumes or folders: %w", err)
	}
	if mode == "" || mode == helperEdit {
		return created.ID, nil
	}
	if err := c.copyProgram(ctx, created.ID); err != nil {
		c.removeHelper(ctx, created.ID)
		return "", fmt.Errorf("could not prepare the helper container: %w", err)
	}
	return created.ID, nil
}

func (c *Client) copyProgram(ctx context.Context, id string) error {
	path, err := executable()
	if err != nil {
		return err
	}
	file, err := os.Open(path)
	if err != nil {
		return err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return err
	}
	return c.unpack(ctx, id, "/", func(w *tar.Writer) error {
		if err := w.WriteHeader(&tar.Header{Name: helperBinary, Mode: 0o755, Size: info.Size()}); err != nil {
			return err
		}
		_, err := io.Copy(w, file)
		return err
	})
}

// removeHelper also removes the empty volumes its image may have declared. The mounted ones stay.
func (c *Client) removeHelper(ctx context.Context, id string) {
	_ = c.send(context.WithoutCancel(ctx), http.MethodDelete, "/containers/"+url.PathEscape(id)+"?force=1&v=1", nil, nil)
}

// finishHelper starts a helper, unless it runs already, and waits for the end.
func (c *Client) finishHelper(ctx context.Context, id string) error {
	if err := c.act(ctx, id, "start"); err != nil {
		return err
	}
	var result struct{ StatusCode int }
	if err := c.send(ctx, http.MethodPost, "/containers/"+url.PathEscape(id)+"/wait", nil, &result); err != nil {
		return err
	}
	if result.StatusCode != 0 {
		return fmt.Errorf("the helper container failed: %s", c.helperLog(ctx, id))
	}
	return nil
}

func (c *Client) helperLog(ctx context.Context, id string) string {
	resp, err := c.request(ctx, http.MethodGet, "/containers/"+url.PathEscape(id)+"/logs?stderr=1&tail=5", nil)
	if err != nil {
		return err.Error()
	}
	defer resp.Body.Close()
	data, _ := io.ReadAll(io.LimitReader(resp.Body, 2000))
	// Each line has a header of 8 bytes.
	return string(data[min(8, len(data)):])
}

func (c *Client) runHelper(ctx context.Context, imageID string, sources []Source, mode string) error {
	id, err := c.createHelper(ctx, imageID, sources, mode)
	if err != nil {
		return err
	}
	defer c.removeHelper(ctx, id)
	return c.finishHelper(ctx, id)
}

// unpack extracts what fill writes into a directory of a container.
func (c *Client) unpack(ctx context.Context, id, dir string, fill func(*tar.Writer) error) error {
	reader, writer := io.Pipe()
	filled := make(chan error, 1)
	go func() {
		w := tar.NewWriter(writer)
		err := fill(w)
		if err == nil {
			err = w.Close()
		}
		writer.CloseWithError(err)
		filled <- err
	}()
	path := "/containers/" + url.PathEscape(id) + "/archive?path=" + url.QueryEscape(dir)
	resp, err := c.stream(ctx, http.MethodPut, path, reader)
	reader.CloseWithError(errors.New("Docker stopped reading"))
	if fillErr := <-filled; fillErr != nil && err == nil {
		err = fillErr
	}
	if err != nil {
		return err
	}
	return resp.Body.Close()
}
