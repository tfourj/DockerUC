package docker

import (
	"archive/tar"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"path"
	"strings"
	"time"
	"unicode/utf8"

	"go.yaml.in/yaml/v3"
)

// A newer version is another tag, which the compose file names. It is changed there too, or Compose would go back to
// the old version the next time it runs. Only the tag is replaced, everything else in the file stays as it is.

const maxComposeFile = 4 << 20

// imageNode finds the image of a service in a compose file, nil when the file does not set it.
func imageNode(data []byte, service string) (*yaml.Node, error) {
	var document yaml.Node
	if err := yaml.Unmarshal(data, &document); err != nil {
		return nil, fmt.Errorf("it cannot be read: %w", err)
	}
	if len(document.Content) == 0 {
		return nil, nil
	}
	node := document.Content[0]
	for _, key := range []string{"services", service, "image"} {
		if node = entry(node, key); node == nil {
			return nil, nil
		}
	}
	return node, nil
}

func entry(node *yaml.Node, key string) *yaml.Node {
	if node.Kind != yaml.MappingNode {
		return nil
	}
	for i := 0; i+1 < len(node.Content); i += 2 {
		if node.Content[i].Value == key {
			return node.Content[i+1]
		}
	}
	return nil
}

// setImage replaces the image of a service in a compose file. found is false when the file does not set it, and the
// result is nil when it names the new image already.
func setImage(data []byte, service, from, to string) (changed []byte, found bool, err error) {
	node, err := imageNode(data, service)
	if err != nil || node == nil {
		return nil, false, err
	}
	switch {
	case node.Kind != yaml.ScalarNode || node.Anchor != "":
		return nil, true, errors.New("other parts of it share the image")
	case strings.Contains(node.Value, "$"):
		return nil, true, fmt.Errorf("the image is set with a variable, %s", node.Value)
	case node.Value == to:
		return nil, true, nil
	case node.Value != from:
		return nil, true, fmt.Errorf("it has %s, but the container runs %s", node.Value, from)
	}
	at, ok := offset(data, node.Line, node.Column)
	if ok && (data[at] == '"' || data[at] == '\'') {
		at++
	}
	if !ok || !bytes.HasPrefix(data[at:], []byte(from)) {
		return nil, true, errors.New("the image is written in an unusual way")
	}
	changed = append(append(bytes.Clone(data[:at]), to...), data[at+len(from):]...)
	if after, err := imageNode(changed, service); err != nil || after == nil || after.Value != to {
		return nil, true, errors.New("the image is written in an unusual way")
	}
	return changed, true, nil
}

// offset is where a line and column start. Both count from 1, and columns count characters.
func offset(data []byte, line, column int) (int, bool) {
	at := 0
	for ; line > 1; line-- {
		next := bytes.IndexByte(data[at:], '\n')
		if next < 0 {
			return 0, false
		}
		at += next + 1
	}
	for ; column > 1 && at < len(data); column-- {
		_, size := utf8.DecodeRune(data[at:])
		at += size
	}
	return at, at < len(data)
}

// composeFiles are the files a container was created from. Later ones override earlier ones.
func (d details) composeFiles() []string {
	var files []string
	for _, file := range strings.Split(d.label("com.docker.compose.project.config_files"), ",") {
		if file = strings.TrimSpace(file); file == "" {
			continue
		}
		if !path.IsAbs(file) {
			file = path.Join(d.label("com.docker.compose.project.working_dir"), file)
		}
		files = append(files, path.Clean(file))
	}
	return files
}

// changeCompose changes the image of a container's service in its compose file, or with dry only checks that this is
// possible. It reports whether the file was changed. Containers without Compose have no file.
func (c *Client) changeCompose(ctx context.Context, d details, from, to string, dry bool) (bool, error) {
	if d.label("com.docker.compose.project") == "" {
		return false, nil
	}
	service, files := d.label("com.docker.compose.service"), d.composeFiles()
	for i := len(files) - 1; i >= 0; i-- {
		file := files[i]
		if !path.IsAbs(file) {
			break
		}
		changed, found, err := c.editFile(ctx, d.Image, file, dry, func(data []byte) ([]byte, bool, error) {
			return setImage(data, service, from, to)
		})
		if err != nil {
			return false, fmt.Errorf("%s cannot be changed, set the version there by hand: %w", file, err)
		}
		if found {
			return changed, nil
		}
	}
	return false, fmt.Errorf("no compose file sets the image of %s, change the version by hand", service)
}

// editFile changes a file on the machine through a helper container, since the agent may run in one itself.
func (c *Client) editFile(ctx context.Context, imageID, file string, dry bool,
	edit func([]byte) (after []byte, found bool, err error)) (changed, found bool, err error) {
	mode := helperEdit
	if dry {
		mode = ""
	}
	helper, err := c.createHelper(ctx, imageID, []Source{{Kind: kindFolder, Name: path.Dir(file)}}, mode)
	if err != nil {
		return false, false, err
	}
	defer c.removeHelper(ctx, helper)
	name := helperRoot + "/0/" + path.Base(file)
	header, before, err := c.readFile(ctx, helper, name)
	if err != nil {
		return false, false, err
	}
	after, found, err := edit(before)
	if err != nil || after == nil || dry {
		return false, found, err
	}
	header.ModTime = time.Now()
	if err := c.writeFile(ctx, helper, name, *header, after); err != nil {
		return false, true, errors.Join(err, c.writeFile(context.WithoutCancel(ctx), helper, name, *header, before))
	}
	return true, true, nil
}

func (c *Client) readFile(ctx context.Context, container, name string) (*tar.Header, []byte, error) {
	query := url.Values{"path": {name}}
	resp, err := c.request(ctx, http.MethodGet, "/containers/"+url.PathEscape(container)+"/archive?"+query.Encode(), nil)
	if errors.Is(err, errNotFound) {
		return nil, nil, errors.New("the file does not exist on this machine")
	}
	if err != nil {
		return nil, nil, err
	}
	defer resp.Body.Close()
	r := tar.NewReader(resp.Body)
	header, err := r.Next()
	if err != nil {
		return nil, nil, err
	}
	if header.Typeflag != tar.TypeReg {
		return nil, nil, errors.New("it is a link, not a regular file")
	}
	if header.Size > maxComposeFile {
		return nil, nil, errors.New("the file is too large")
	}
	data, err := io.ReadAll(r)
	return header, data, err
}

// writeFile replaces a file and reads it again, so that a full disk is noticed.
func (c *Client) writeFile(ctx context.Context, container, name string, header tar.Header, data []byte) error {
	header.Name, header.Size = path.Base(name), int64(len(data))
	err := c.unpack(ctx, container, path.Dir(name), func(w *tar.Writer) error {
		if err := w.WriteHeader(&header); err != nil {
			return err
		}
		_, err := w.Write(data)
		return err
	})
	if err != nil {
		return err
	}
	_, written, err := c.readFile(ctx, container, name)
	if err == nil && !bytes.Equal(written, data) {
		err = errors.New("the file was not written completely")
	}
	return err
}

// withImage is the container as it would be with another image name.
func (d details) withImage(image string) details {
	d.Config = without(d.Config, nil)
	d.Config["Image"] = image
	return d
}

// sameRepository reports whether two image names only differ in their tag.
func sameRepository(a, b string) bool {
	first, _, errA := splitImage(a)
	second, _, errB := splitImage(b)
	return errA == nil && errB == nil && first == second
}
