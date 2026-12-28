package docker

import (
	"context"
	"errors"
	"path"
	"slices"
	"strings"
)

// File is a compose file or the .env next to it. A backup keeps these to look up, a restore does not write them.
type File struct {
	Path string `json:"path"`
	Data []byte `json:"data"`
}

var errNoFile = errors.New("the file does not exist on this machine")

// coolifyRoot is where Coolify keeps its files.
var coolifyRoot = "/data/coolify"

// coolifyDirs is where Coolify keeps the files of a project. It runs Compose for apps in a container of its own, so the
// path that Compose noted does not exist on the machine.
func (d details) coolifyDirs() []string {
	project := d.label("com.docker.compose.project")
	if d.label("coolify.managed") == "" || project == "" || strings.ContainsAny(project, "/.") {
		return nil
	}
	return []string{coolifyRoot + "/applications/" + project, coolifyRoot + "/services/" + project}
}

// projectFiles reads the compose files of containers with their .env, and tells which could not be read.
func (c *Client) projectFiles(ctx context.Context, containers []details) (files []File, missing []string) {
	tried := map[string]error{}
	read := func(imageID, name string) error {
		if err, ok := tried[name]; ok {
			return err
		}
		data, err := c.lookUp(ctx, imageID, name)
		tried[name] = err
		if err == nil {
			files = append(files, File{name, data})
		}
		return err
	}
	for _, d := range containers {
		dirs := []string{d.label("com.docker.compose.project.working_dir")}
		for _, file := range d.composeFiles() {
			err := read(d.Image, file)
			if errors.Is(err, errNoFile) {
				for _, dir := range d.coolifyDirs() {
					for _, name := range []string{"docker-compose.yaml", "docker-compose.yml"} {
						if err != nil && read(d.Image, dir+"/"+name) == nil {
							err = nil
							dirs = append(dirs, dir)
						}
					}
				}
			}
			if text := "compose file " + file; err != nil && !slices.Contains(missing, text) {
				missing = append(missing, text)
			}
		}
		for _, dir := range dirs {
			if !path.IsAbs(dir) {
				continue
			}
			file := path.Join(dir, ".env")
			if err := read(d.Image, file); err != nil && !errors.Is(err, errNoFile) &&
				!slices.Contains(missing, "file "+file) {
				missing = append(missing, "file "+file)
			}
		}
	}
	return files, missing
}

// lookUp reads a file on the machine through a helper container.
func (c *Client) lookUp(ctx context.Context, imageID, file string) ([]byte, error) {
	if !path.IsAbs(file) {
		return nil, errNoFile
	}
	helper, err := c.createHelper(ctx, imageID, []Source{{Kind: kindFolder, Name: path.Dir(file)}}, "")
	if err != nil {
		// Docker refuses to mount a folder that is not there.
		if strings.Contains(err.Error(), "source path does not exist") {
			return nil, errNoFile
		}
		return nil, err
	}
	defer c.removeHelper(ctx, helper)
	_, data, err := c.readFile(ctx, helper, helperRoot+"/0/"+path.Base(file))
	return data, err
}
