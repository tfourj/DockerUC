package docker

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"encoding/json"
	"strings"
)

// maxListed limits how many files a listing names, so that it stays small enough to look through.
var maxListed = 500_000

// listing names the files of a backup, so that DockerUC can show them without reading all of it. It is gzipped and
// has one JSON line for each: [path, type, size, modified]. The path starts with the index of the source, and the time
// is in Unix seconds. A last line of null means that there are more. Keep in sync with src/server/backups/tree.ts.
type listing struct {
	buf   bytes.Buffer
	zip   *gzip.Writer
	lines *json.Encoder
	count int
}

func newListing() *listing {
	l := &listing{}
	l.zip = gzip.NewWriter(&l.buf)
	l.lines = json.NewEncoder(l.zip)
	l.lines.SetEscapeHTML(false)
	return l
}

// add never fails, since it writes to memory.
func (l *listing) add(header *tar.Header) {
	l.count++
	if l.count > maxListed {
		return
	}
	kind := "other"
	switch header.Typeflag {
	case tar.TypeDir:
		kind = "folder"
	case tar.TypeReg:
		kind = "file"
	case tar.TypeSymlink, tar.TypeLink:
		kind = "link"
	}
	_ = l.lines.Encode([]any{strings.TrimSuffix(header.Name, "/"), kind, header.Size, header.ModTime.Unix()})
}

func (l *listing) close() []byte {
	if l.count > maxListed {
		_ = l.lines.Encode(nil)
	}
	_ = l.zip.Close()
	return l.buf.Bytes()
}
