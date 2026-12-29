package docker

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"
)

const (
	kindVolume = "volume"
	kindFolder = "folder"
	// sourcesFile is the first file of a backup and lists what follows.
	sourcesFile = "sources.json"
	// filesFile follows it and holds the compose files. Keep in sync with src/server/backups/files.ts.
	filesFile = "compose.json"
)

// Source is a volume, or a folder of the machine that is mounted into a container.
type Source struct {
	Kind string `json:"kind"`
	// Name of the volume, or path of the folder.
	Name string `json:"name"`
	// Extra is a folder that a script added, which no container has to mount.
	Extra bool `json:"extra,omitempty"`
}

// Scope is a Compose project, or one container without Compose.
type Scope struct {
	Project string `json:"project"`
	Service string `json:"service"`
}

// BackupOptions choose what is backed up and how.
type BackupOptions struct {
	Scope
	// Stop stops the containers meanwhile. Otherwise files are copied while they are in use.
	Stop bool `json:"stop"`
	// Folders includes mounted folders, not only volumes.
	Folders bool `json:"folders"`
	// Include and Exclude come from scripts, see selection.go.
	Include []string `json:"include"`
	Exclude []string `json:"exclude"`
}

// BackupReport tells what a backup holds.
type BackupReport struct {
	Sources []Source `json:"sources"`
	// Skipped are mounts that hold data but were left out.
	Skipped []string `json:"skipped"`
	// Files are the paths of the compose files and .env files in it.
	Files []string `json:"files"`
	// Index lists what the sources hold, see listing.go.
	Index []byte `json:"-"`
}

// systemPaths are never backed up or replaced, also when a container mounts them.
var systemPaths = []string{
	"/proc", "/sys", "/dev", "/run", "/var/run", "/etc", "/boot", "/usr", "/bin", "/sbin", "/lib", "/var/lib/docker",
}

func within(path, dir string) bool { return path == dir || strings.HasPrefix(path, dir+"/") }

func isSystemPath(path string) bool {
	return path == "/" || slices.ContainsFunc(systemPaths, func(dir string) bool { return within(path, dir) })
}

func (d details) hasEnv(name string, matches func(string) bool) bool {
	return slices.ContainsFunc(list(d.Config, "Env"), func(line any) bool {
		text, _ := line.(string)
		key, value, _ := strings.Cut(text, "=")
		return key == name && matches(value)
	})
}

// isServer reports whether this is DockerUC itself. It has to stay up to sign links, and restoring it would also
// bring back an old list of its backups.
func (c *Client) isServer(d details) bool {
	if strings.HasSuffix(repository(str(d.Config, "Image")), "/dockeruc") {
		return true
	}
	u, err := url.Parse(c.ServerURL)
	if err != nil || c.ServerURL == "" {
		return false
	}
	return d.isCalled(u.Hostname()) || d.hasEnv("BASE_URL", func(value string) bool {
		return strings.TrimRight(value, "/") == c.ServerURL
	})
}

// inScope returns the containers of a project and all others.
func (c *Client) inScope(ctx context.Context, scope Scope) (inside, others []details, err error) {
	var all []container
	if err := c.get(ctx, "/containers/json?all=1", &all); err != nil {
		return nil, nil, err
	}
	for _, ctr := range all {
		if ctr.Labels[helperLabel] != "" {
			continue
		}
		d, err := c.inspect(ctx, ctr.ID)
		if errors.Is(err, errNotFound) {
			continue
		}
		if err != nil {
			return nil, nil, err
		}
		project, service := owner(ctr)
		if project == scope.Project && (project != "" || service == scope.Service) {
			inside = append(inside, d)
		} else {
			others = append(others, d)
		}
	}
	if len(inside) == 0 {
		return nil, nil, errors.New("the project does not exist any more")
	}
	return inside, others, nil
}

// sourcesOf lists the data of containers. Everything read-only is configuration that no update changes.
func (c *Client) sourcesOf(ctx context.Context, containers []details, folders bool) (report BackupReport, err error) {
	report = BackupReport{Sources: []Source{}, Skipped: []string{}}
	skip := func(text string) {
		if !slices.Contains(report.Skipped, text) {
			report.Skipped = append(report.Skipped, text)
		}
	}
	for _, d := range containers {
		for _, m := range d.Mounts {
			source := Source{Kind: kindVolume, Name: m.Name}
			if m.Type == "bind" {
				source = Source{Kind: kindFolder, Name: path.Clean(m.Source)}
			} else if m.Type != "volume" {
				continue
			}
			if !m.RW || slices.Contains(report.Sources, source) {
				continue
			}
			if source.Kind == kindFolder {
				if isSystemPath(source.Name) {
					continue
				}
				if !folders {
					skip("folder " + source.Name)
					continue
				}
				report.Sources = append(report.Sources, source)
				continue
			}
			var volume struct {
				Driver  string
				Options map[string]string
			}
			if err := c.get(ctx, "/volumes/"+url.PathEscape(m.Name), &volume); err != nil {
				return report, fmt.Errorf("could not read volume %s: %w", m.Name, err)
			}
			if volume.Driver != "local" || len(volume.Options) > 0 {
				skip("network volume " + m.Name)
				continue
			}
			report.Sources = append(report.Sources, source)
		}
	}
	report.Sources = withoutNested(report.Sources)
	return report, nil
}

// stopAll stops the running containers and returns the function that starts them again. Until then their ids are kept
// on disk, so an agent that is restarted meanwhile does not leave them stopped.
func (c *Client) stopAll(ctx context.Context, containers []details) (start func() error, err error) {
	var ids []string
	for _, d := range containers {
		if d.State.Running {
			ids = append(ids, d.ID)
		}
	}
	data, err := json.Marshal(ids)
	if err != nil {
		return nil, err
	}
	if err := os.WriteFile(c.stoppedFile(), data, 0o600); err != nil {
		return nil, err
	}
	start = func() error {
		// Also when the time of the backup ran out.
		ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Minute)
		defer cancel()
		return c.startStopped(ctx, ids)
	}
	for _, id := range ids {
		if err := c.act(ctx, id, "stop"); err != nil {
			return nil, errors.Join(err, start())
		}
	}
	return start, nil
}

func (c *Client) stoppedFile() string { return filepath.Join(c.StateDir, "stopped.json") }

// startStopped starts containers again. One that shares the network of another can only start after it, so what
// failed is tried once more.
func (c *Client) startStopped(ctx context.Context, ids []string) error {
	var errs error
	for range 2 {
		errs = nil
		var failed []string
		for _, id := range ids {
			err := c.act(ctx, id, "start")
			if err != nil && !errors.Is(err, errNotFound) {
				failed, errs = append(failed, id), errors.Join(errs, err)
			}
		}
		ids = failed
	}
	if errs != nil {
		return fmt.Errorf("could not start all containers again: %w", errs)
	}
	return os.Remove(c.stoppedFile())
}

// recoverStopped starts containers that an interrupted backup or restore left stopped, once its helper is done.
func (c *Client) recoverStopped(ctx context.Context) error {
	var helpers []container
	filter := url.QueryEscape(`{"label":["` + helperLabel + `"]}`)
	if err := c.get(ctx, "/containers/json?all=1&filters="+filter, &helpers); err != nil {
		return err
	}
	for _, helper := range helpers {
		if helper.State == "running" {
			if err := c.finishHelper(ctx, helper.ID); err != nil {
				log.Print(err)
			}
		}
		c.removeHelper(ctx, helper.ID)
	}
	data, err := os.ReadFile(c.stoppedFile())
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	var ids []string
	if err := json.Unmarshal(data, &ids); err != nil {
		return err
	}
	log.Print("starting containers that an interrupted backup or restore left stopped")
	return c.startStopped(ctx, ids)
}

type openWriter = func() (io.WriteCloser, error)

// Backup writes the data of a project to the writer that open returns, which is only called when there is any.
func (c *Client) Backup(ctx context.Context, opts BackupOptions, open openWriter) (BackupReport, error) {
	inside, _, err := c.inScope(ctx, opts.Scope)
	if err != nil {
		return BackupReport{}, err
	}
	selfID, err := c.self(ctx)
	if err != nil {
		return BackupReport{}, err
	}
	files, missing := c.projectFiles(ctx, inside)
	// The agent holds nothing but its pairing.
	inside = slices.DeleteFunc(inside, func(d details) bool { return d.ID == selfID })
	report := BackupReport{Sources: []Source{}, Skipped: []string{"data of DockerUC itself"}}
	if !slices.ContainsFunc(inside, c.isServer) {
		if report, err = c.sourcesOf(ctx, inside, opts.Folders); err != nil {
			return report, err
		}
		if err := c.addFolders(&report, opts.Include); err != nil {
			return report, err
		}
	}
	exclude := newExclusions(opts.Exclude)
	report.Sources = slices.DeleteFunc(report.Sources, exclude.source)
	report.Skipped = append(report.Skipped, missing...)
	report.Files = []string{}
	for _, file := range files {
		report.Files = append(report.Files, file.Path)
	}
	if len(report.Sources) == 0 {
		if len(files) == 0 {
			return report, nil
		}
		err = c.writeBackup(ctx, "", nil, nil, &report, files, open)
		return report, err
	}
	mode := HelperCopy
	if opts.Stop {
		mode = ""
	}
	helper, err := c.createHelper(ctx, inside[0].Image, report.Sources, mode)
	if err != nil {
		return report, err
	}
	defer c.removeHelper(ctx, helper)

	if opts.Stop {
		done, err := c.engage(opts.Scope)
		if err != nil {
			return report, err
		}
		defer done()
		// A socket proxy leads to Docker, so it has to stay up.
		start, err := c.stopAll(ctx, slices.DeleteFunc(slices.Clone(inside), c.reachedThrough))
		if err != nil {
			return report, err
		}
		err = c.writeBackup(ctx, helper, nil, exclude, &report, files, open)
		return report, errors.Join(err, start())
	}
	copies, unsafe, err := c.prepareDatabases(ctx, helper, report.Sources, exclude)
	if err != nil {
		// The files are still worth saving as they are.
		log.Printf("could not copy databases: %v", err)
		unsafe = []string{"safe copies of databases (" + err.Error() + ")"}
	}
	report.Skipped = append(report.Skipped, unsafe...)
	err = c.writeBackup(ctx, helper, copies, exclude, &report, files, open)
	return report, err
}

// writeBackup writes the archive and adds the list of its files to the report.
func (c *Client) writeBackup(ctx context.Context, helper string, copies databases, exclude exclusions,
	report *BackupReport, files []File, open openWriter) error {
	listed := newListing()
	out, err := open()
	if err != nil {
		return err
	}
	zip, err := gzip.NewWriterLevel(out, gzip.BestSpeed)
	if err != nil {
		return err
	}
	w := tar.NewWriter(zip)
	if err := writeJSON(w, sourcesFile, report.Sources); err != nil {
		return err
	}
	if len(files) > 0 {
		if err := writeJSON(w, filesFile, files); err != nil {
			return err
		}
	}
	for i, source := range report.Sources {
		if err := c.readSource(ctx, helper, i, source, copies, exclude, w, listed); err != nil {
			return err
		}
	}
	if err := w.Close(); err != nil {
		return err
	}
	if err := zip.Close(); err != nil {
		return err
	}
	if err := out.Close(); err != nil {
		return err
	}
	if len(report.Sources) > 0 {
		report.Index = listed.close()
	}
	return nil
}

func writeJSON(w *tar.Writer, name string, value any) error {
	data, err := json.Marshal(value)
	if err != nil {
		return err
	}
	if err := w.WriteHeader(&tar.Header{Name: name, Mode: 0o600, Size: int64(len(data))}); err != nil {
		return err
	}
	_, err = w.Write(data)
	return err
}

// readSource copies a volume from Docker's archive. Its files are named after the mount point, which is the index.
func (c *Client) readSource(ctx context.Context, helper string, index int, source Source, copies databases,
	exclude exclusions, w *tar.Writer, listed *listing) error {
	// What is wrong with the storage comes from the writer and speaks for itself.
	unreadable := func(err error) error {
		return fmt.Errorf("could not read %s %s: %w", source.Kind, source.Name, err)
	}
	dir := url.QueryEscape(helperRoot + "/" + strconv.Itoa(index))
	resp, err := c.request(ctx, http.MethodGet, "/containers/"+url.PathEscape(helper)+"/archive?path="+dir, nil)
	if err != nil {
		return unreadable(err)
	}
	defer resp.Body.Close()
	var later, linked []*tar.Header
	for r := tar.NewReader(resp.Body); ; {
		header, err := r.Next()
		if errors.Is(err, io.EOF) {
			resp.Body.Close()
			if err := c.writeDatabases(ctx, helper, copies, later, w, listed); err != nil {
				return err
			}
			return c.writeLinked(ctx, helper, linked, w, listed)
		}
		if err != nil {
			return unreadable(errChanged{err})
		}
		if _, rest, _ := strings.Cut(header.Name, "/"); within(rest, stagedDir) || within(rest, replacedDir) {
			continue
		}
		if source.Extra && header.Name == strconv.Itoa(index) && header.Typeflag != tar.TypeDir {
			return fmt.Errorf("%s is a file, add its folder instead", source.Name)
		}
		if exclude.file(source, header.Name) || copies.partOf(header.Name) {
			continue
		}
		if header.Typeflag == tar.TypeLink && exclude.file(source, header.Linkname) {
			if copies[header.Name].File == "" {
				linked = append(linked, header)
				continue
			}
			header.Typeflag, header.Linkname = tar.TypeReg, ""
		}
		if copies.holds(header) {
			later = append(later, header)
			continue
		}
		if err := w.WriteHeader(header); err != nil {
			return err
		}
		if _, err := io.Copy(writerOnly{w}, readerOnly{r}); err != nil {
			if errors.Is(err, io.ErrUnexpectedEOF) {
				return unreadable(errChanged{err})
			}
			return err
		}
		listed.add(header)
	}
}

type writerOnly struct{ io.Writer }
type readerOnly struct{ io.Reader }

// errChanged means files shrank or disappeared while Docker read them, so the archive is broken.
type errChanged struct{ error }

func (e errChanged) Error() string { return "files changed while they were read, " + e.error.Error() }

// Changed reports whether another try, or stopping the containers, can help.
func Changed(err error) bool {
	var changed errChanged
	return errors.As(err, &changed)
}

// ServiceImage is the build a service ran when the backup was made. Digest is empty for images built locally.
type ServiceImage struct {
	Service string `json:"service"`
	Image   string `json:"image"`
	Digest  string `json:"digest"`
}

type imageChange struct {
	container details
	old, next imageDetails
	platform  string
	// from is the image name the service has now, when the backup is from an earlier version.
	from string
}

// Restore brings back the data of a project and the builds it belongs to. Everything is downloaded and checked next to
// the current data first; only then the containers stop.
func (c *Client) Restore(ctx context.Context, scope Scope, images []ServiceImage, in io.Reader) (err error) {
	inside, others, err := c.inScope(ctx, scope)
	if err != nil {
		return err
	}
	selfID, err := c.self(ctx)
	if err != nil {
		return err
	}
	for _, d := range inside {
		if d.ID == selfID {
			return errors.New("the agent cannot replace its own data")
		}
		if c.isServer(d) {
			return errors.New("DockerUC cannot restore itself")
		}
		if c.reachedThrough(d) {
			return errors.New("the agent reaches Docker through this project")
		}
	}
	done, err := c.engage(scope)
	if err != nil {
		return err
	}
	defer done()
	changes, err := c.imageChanges(ctx, scope, inside, others, images)
	replaced := 0
	defer func() {
		if err != nil {
			for _, change := range changes[replaced:] {
				if change.from == "" {
					c.restoreTag(ctx, change.container)
				}
			}
		}
	}()
	if err != nil {
		return err
	}

	zip, err := gzip.NewReader(in)
	if err != nil {
		return err
	}
	r := tar.NewReader(zip)
	header, err := r.Next()
	if err != nil || header.Name != sourcesFile {
		return errors.Join(errors.New("the backup cannot be read"), err)
	}
	var sources []Source
	if err := json.NewDecoder(r).Decode(&sources); err != nil {
		return err
	}
	if err := c.checkSources(sources, inside, others); err != nil {
		return err
	}
	image := inside[0].Image
	if err := c.runHelper(ctx, image, sources, HelperClean); err != nil {
		return err
	}
	helper, err := c.createHelper(ctx, image, sources, HelperSwap)
	if err != nil {
		return err
	}
	defer c.removeHelper(ctx, helper)
	if err := c.stage(ctx, helper, r, zip, in, len(sources)); err != nil {
		return errors.Join(fmt.Errorf("nothing was changed: %w", err),
			c.runHelper(context.WithoutCancel(ctx), image, sources, HelperClean))
	}

	log.Printf("restoring %s", scope.Project+scope.Service)
	start, err := c.stopAll(ctx, inside)
	if err != nil {
		return err
	}
	if err := c.finishHelper(ctx, helper); err != nil {
		return errors.Join(err, start())
	}
	// The replaced containers may need the others to come up.
	for _, d := range inside {
		changed := slices.ContainsFunc(changes, func(change imageChange) bool { return change.container.ID == d.ID })
		if d.State.Running && !changed {
			if err := c.act(ctx, d.ID, "start"); err != nil {
				log.Printf("could not start %s yet: %v", d.name(), err)
			}
		}
	}
	for _, change := range changes {
		to := str(change.container.Config, "Image")
		edited := false
		if change.from != "" {
			if edited, err = c.changeCompose(ctx, change.container, change.from, to, false); err != nil {
				return errors.Join(fmt.Errorf("the data was restored, but not the version: %w", err), start())
			}
		}
		if err := c.replace(ctx, change.container, change.old, change.next, change.platform); err != nil {
			if edited {
				c.undoCompose(ctx, change.container, to, change.from)
			}
			err = fmt.Errorf("the data was restored, but not the version of %s: %w", change.container.name(), err)
			return errors.Join(err, start())
		}
		replaced++
	}
	return start()
}

// checkSources makes sure that each volume still belongs to the project alone, and that folders of scripts are allowed.
func (c *Client) checkSources(sources []Source, inside, others []details) error {
	mounts := func(d details, source Source) bool {
		return slices.ContainsFunc(d.Mounts, func(m mount) bool {
			if source.Kind == kindVolume {
				return m.Type == "volume" && m.Name == source.Name
			}
			return m.Type == "bind" && path.Clean(m.Source) == source.Name && !isSystemPath(source.Name)
		})
	}
	for _, source := range sources {
		if source.Extra {
			if source.Kind != kindFolder || !c.permitted(source.Name) {
				return fmt.Errorf("the folder %s was not allowed on this machine", source.Name)
			}
		} else if !slices.ContainsFunc(inside, func(d details) bool { return mounts(d, source) }) {
			return fmt.Errorf("the project does not use %s %s any more", source.Kind, source.Name)
		}
		for _, d := range others {
			if d.State.Running && mounts(d, source) {
				return fmt.Errorf("%s also uses %s %s, stop it first", d.name(), source.Kind, source.Name)
			}
		}
	}
	return nil
}

// imageChanges pulls the builds of the backup for services that run another one by now.
func (c *Client) imageChanges(ctx context.Context, scope Scope, inside, others []details, images []ServiceImage) (
	changes []imageChange, err error) {
	for _, d := range inside {
		service := d.label("com.docker.compose.service")
		if scope.Project == "" {
			service = d.name()
		}
		i := slices.IndexFunc(images, func(image ServiceImage) bool { return image.Service == service })
		if i < 0 || images[i].Digest == "" {
			continue
		}
		from := ""
		if image := str(d.Config, "Image"); image != images[i].Image && sameRepository(image, images[i].Image) {
			from = image
		} else if image != images[i].Image {
			return changes, fmt.Errorf("%s runs %s now, but the backup belongs to %s. Change the compose file back first",
				d.name(), image, images[i].Image)
		}
		old, err := c.inspectImage(ctx, d.Image)
		if errors.Is(err, errNotFound) {
			return changes, fmt.Errorf("the image %s runs was deleted, create the container again once by hand", d.name())
		}
		if err != nil {
			return changes, fmt.Errorf("could not read the current image of %s: %w", d.name(), err)
		}
		if from == "" && slices.Contains(pickDigests(images[i].Image, old.RepoDigests), images[i].Digest) {
			continue
		}
		if err := errors.Join(d.checkSupported(), d.checkShared(slices.Concat(inside, others))); err != nil {
			return changes, fmt.Errorf("%s: %w", d.name(), err)
		}
		if from != "" {
			if _, err := c.changeCompose(ctx, d, from, images[i].Image, true); err != nil {
				return changes, err
			}
		}
		next, platform, err := c.fetch(ctx, images[i].Image, images[i].Digest, old)
		if err != nil {
			return changes, err
		}
		changes = append(changes, imageChange{d.withImage(images[i].Image), old, next, platform, from})
	}
	return changes, nil
}

// stage extracts each volume into a directory inside of it and then reads the backup to its end, which proves that
// nothing is missing.
func (c *Client) stage(ctx context.Context, helper string, r *tar.Reader, zip, in io.Reader, count int) error {
	header, err := r.Next()
	if err == nil && header.Name == filesFile {
		header, err = r.Next()
	}
	for i := range count {
		prefix := strconv.Itoa(i) + "/"
		unpackErr := c.unpack(ctx, helper, helperRoot+"/"+strconv.Itoa(i), func(w *tar.Writer) error {
			for ; err == nil && strings.HasPrefix(header.Name, prefix); header, err = r.Next() {
				header.Name = stagedDir + "/" + strings.TrimPrefix(header.Name, prefix)
				if header.Typeflag == tar.TypeLink {
					header.Linkname = stagedDir + "/" + strings.TrimPrefix(header.Linkname, prefix)
				}
				if err := w.WriteHeader(header); err != nil {
					return err
				}
				if _, err := io.Copy(writerOnly{w}, readerOnly{r}); err != nil {
					return err
				}
			}
			if errors.Is(err, io.EOF) {
				return nil
			}
			return err
		})
		if unpackErr != nil {
			return unpackErr
		}
	}
	if !errors.Is(err, io.EOF) {
		return errors.Join(errors.New("the backup has unexpected files"), err)
	}
	for _, rest := range []io.Reader{zip, in} {
		if _, err := io.Copy(io.Discard, rest); err != nil {
			return err
		}
	}
	return nil
}

// Control starts, stops or restarts the containers of a service.
func (c *Client) Control(ctx context.Context, scope Scope, action string) error {
	if !slices.Contains([]string{"start", "stop", "restart"}, action) {
		return errors.New("the action is unknown")
	}
	if c.isEngaged(scope) {
		return errors.New("an update, backup or restore of this project is running")
	}
	inside, _, err := c.inScope(ctx, scope)
	if err != nil {
		return err
	}
	selfID, err := c.self(ctx)
	if err != nil {
		return err
	}
	inside = slices.DeleteFunc(inside, func(d details) bool {
		return scope.Project != "" && d.label("com.docker.compose.service") != scope.Service
	})
	if len(inside) == 0 {
		return errors.New("the container does not exist any more")
	}
	for _, d := range inside {
		if action != "start" && c.reachedThrough(d) {
			return errors.New("the agent reaches Docker through this container")
		}
		if action == "stop" && (d.ID == selfID || c.isServer(d)) {
			return errors.New("DockerUC could not start this container again")
		}
	}
	for _, d := range inside {
		if err := c.act(ctx, d.ID, action); err != nil {
			return err
		}
	}
	return nil
}

func (s Scope) key() string {
	if s.Project != "" {
		return s.Project
	}
	return "/" + s.Service
}

// engage reserves a project, so that nothing starts containers which have to stay stopped.
func (c *Client) engage(scope Scope) (done func(), err error) {
	c.engagedMu.Lock()
	defer c.engagedMu.Unlock()
	if c.engaged[scope.key()] {
		return nil, errors.New("another change of this project is running")
	}
	c.engaged[scope.key()] = true
	return func() {
		c.engagedMu.Lock()
		defer c.engagedMu.Unlock()
		delete(c.engaged, scope.key())
	}, nil
}

func (c *Client) isEngaged(scope Scope) bool {
	c.engagedMu.Lock()
	defer c.engagedMu.Unlock()
	return c.engaged[scope.key()]
}
