package docker

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"io"
	"testing"
	"time"
)

func unzip(t *testing.T, data []byte) string {
	t.Helper()
	zip, err := gzip.NewReader(bytes.NewReader(data))
	if err != nil {
		t.Fatal(err)
	}
	text, err := io.ReadAll(zip)
	if err != nil {
		t.Fatal(err)
	}
	return string(text)
}

func TestListing(t *testing.T) {
	limit := maxListed
	t.Cleanup(func() { maxListed = limit })
	maxListed = 3
	add := func(l *listing, name string, kind byte, size int64) {
		l.add(&tar.Header{Name: name, Typeflag: kind, Size: size, ModTime: time.Unix(1700000000, 5)})
	}
	l := newListing()
	add(l, "0/", tar.TypeDir, 0)
	add(l, "0/a <b>\n", tar.TypeReg, 12)
	add(l, "0/link", tar.TypeSymlink, 0)
	want := `["0","folder",0,1700000000]
["0/a <b>\n","file",12,1700000000]
["0/link","link",0,1700000000]
`
	if got := unzip(t, l.close()); got != want {
		t.Errorf("got %s", got)
	}

	l = newListing()
	for range 5 {
		add(l, "0/a", tar.TypeFifo, 0)
	}
	line := `["0/a","other",0,1700000000]` + "\n"
	if got := unzip(t, l.close()); got != line+line+line+"null\n" {
		t.Errorf("got %s", got)
	}
}
