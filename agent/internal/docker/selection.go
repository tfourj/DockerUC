package docker

import (
	"archive/tar"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"path"
	"path/filepath"
	"slices"
	"strings"
)

// Scripts can add folders to a backup and leave out files. A folder that no container mounts has to be allowed on the
// machine, because a restore also writes to it.

// permitted reports whether a folder may be added to backups and restored.
func (c *Client) permitted(folder string) bool {
	allowed := func(folder string) bool {
		return !isSystemPath(folder) && slices.ContainsFunc(c.BackupPaths, func(dir string) bool {
			return within(folder, dir) || within(folder, resolved(dir))
		})
	}
	return path.IsAbs(folder) && path.Clean(folder) == folder && allowed(folder) && allowed(resolved(folder))
}

// resolved follows links. In a container the agent cannot see the folders of the machine, and keeps the name.
func resolved(folder string) string {
	if target, err := filepath.EvalSymlinks(folder); err == nil {
		return target
	}
	return folder
}

// addFolders adds the folders of scripts to the data of a project.
func (c *Client) addFolders(report *BackupReport, folders []string) error {
	for _, folder := range folders {
		if !c.permitted(folder) {
			return fmt.Errorf("the folder %s was not allowed on this machine", folder)
		}
		if !slices.ContainsFunc(report.Sources, func(s Source) bool { return s.Kind == kindFolder && s.Name == folder }) {
			report.Sources = append(report.Sources, Source{Kind: kindFolder, Name: folder, Extra: true})
		}
		report.Skipped = slices.DeleteFunc(report.Skipped, func(text string) bool {
			skipped, ok := strings.CutPrefix(text, "folder ")
			return ok && within(skipped, folder)
		})
	}
	report.Sources = withoutNested(report.Sources)
	return nil
}

// withoutNested removes folders inside of others, which hold them already.
func withoutNested(sources []Source) []Source {
	all := slices.Clone(sources)
	return slices.DeleteFunc(sources, func(s Source) bool {
		return s.Kind == kindFolder && slices.ContainsFunc(all, func(other Source) bool {
			return other.Kind == kindFolder && other.Name != s.Name && within(s.Name, other.Name)
		})
	})
}

// exclusions are patterns of what to leave out. Those with a slash match from the name of the source on, others match
// any name.
type exclusions []string

// newExclusions gives * its meaning and takes everything else literally.
func newExclusions(patterns []string) exclusions {
	literal := strings.NewReplacer(`\`, `\\`, `[`, `\[`, `?`, `\?`)
	result := exclusions{}
	for _, pattern := range patterns {
		if pattern = strings.TrimRight(pattern, "/"); pattern != "" {
			result = append(result, literal.Replace(pattern))
		}
	}
	return result
}

func (e exclusions) match(name string) bool {
	return slices.ContainsFunc(e, func(pattern string) bool {
		text := name
		if !strings.Contains(pattern, "/") {
			text = path.Base(name)
		}
		ok, _ := path.Match(pattern, text)
		return ok
	})
}

// source reports whether a volume or folder is left out as a whole.
func (e exclusions) source(source Source) bool { return e.match(source.Name) }

// file reports whether a file, or a directory it is in, is left out. The name starts with the index of the source, like
// in the backup.
func (e exclusions) file(source Source, name string) bool {
	if len(e) == 0 {
		return false
	}
	_, rest, _ := strings.Cut(strings.TrimRight(name, "/"), "/")
	full := source.Name
	for part := range strings.SplitSeq(rest, "/") {
		if part == "" {
			continue
		}
		full += "/" + part
		if e.match(full) {
			return true
		}
	}
	return false
}

// writeLinked saves files that are hard links to one that was left out. The first of them takes over its content.
func (c *Client) writeLinked(ctx context.Context, helper string, headers []*tar.Header, w *tar.Writer,
	listed *listing) error {
	names := map[string]string{}
	for _, header := range headers {
		if name, ok := names[header.Linkname]; ok {
			header.Linkname = name
			if err := w.WriteHeader(header); err != nil {
				return err
			}
			listed.add(header)
			continue
		}
		names[header.Linkname] = header.Name
		if err := c.writeOne(ctx, helper, header, w); err != nil {
			return err
		}
		listed.add(header)
	}
	return nil
}

func (c *Client) writeOne(ctx context.Context, helper string, header *tar.Header, w *tar.Writer) error {
	file := url.QueryEscape(helperRoot + "/" + header.Name)
	resp, err := c.request(ctx, http.MethodGet, "/containers/"+url.PathEscape(helper)+"/archive?path="+file, nil)
	if err != nil {
		return errChanged{err}
	}
	defer resp.Body.Close()
	r := tar.NewReader(resp.Body)
	found, err := r.Next()
	if err != nil {
		return errChanged{err}
	}
	if found.Typeflag != tar.TypeReg {
		return errChanged{errors.New(header.Name + " is another kind of file now")}
	}
	header.Typeflag, header.Linkname, header.Size = tar.TypeReg, "", found.Size
	if err := w.WriteHeader(header); err != nil {
		return err
	}
	if _, err := io.Copy(writerOnly{w}, readerOnly{r}); errors.Is(err, io.ErrUnexpectedEOF) {
		return errChanged{err}
	} else if err != nil {
		return err
	}
	return nil
}
