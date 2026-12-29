package docker

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestExclusions(t *testing.T) {
	volume := Source{Kind: kindVolume, Name: "web_data"}
	folder := Source{Kind: kindFolder, Name: "/srv/web/data"}
	e := newExclusions([]string{"*.log", "cache", "web_data/tmp/*", "/srv/web/data/thumbs/", "[1]", ""})
	for _, test := range []struct {
		source Source
		name   string
		want   bool
	}{
		{volume, "0/", false},
		{volume, "0/a.log", true},
		{volume, "0/sub/a.log", true},
		{volume, "0/a.logs", false},
		{volume, "0/sub/cache/", true},
		{volume, "0/sub/cache/deep/file", true},
		{volume, "0/tmp/", false},
		{volume, "0/tmp/x/y", true},
		{volume, "0/other/tmp/x", false},
		{volume, "0/[1]", true},
		{volume, "0/1", false},
		{folder, "1/thumbs", true},
		{folder, "1/thumbs/a", true},
		{folder, "1/thumbsup", false},
	} {
		if got := e.file(test.source, test.name); got != test.want {
			t.Errorf("%s in %s: got %v", test.name, test.source.Name, got)
		}
	}
	for pattern, want := range map[string]bool{"web_data": true, "web_*": true, "web": false, "web_data/tmp": false} {
		if got := newExclusions([]string{pattern}).source(volume); got != want {
			t.Errorf("%s: got %v", pattern, got)
		}
	}
	if !newExclusions([]string{"/srv/web/data"}).source(folder) {
		t.Error("the folder was not left out")
	}
}

func TestPermitted(t *testing.T) {
	dir := t.TempDir()
	if err := errors.Join(os.Mkdir(filepath.Join(dir, "in"), 0o755), os.Symlink(t.TempDir(), filepath.Join(dir, "link")),
		os.Symlink("in", filepath.Join(dir, "inside"))); err != nil {
		t.Fatal(err)
	}
	c := &Client{BackupPaths: []string{dir, "/etc", "/srv/web"}}
	for folder, want := range map[string]bool{
		dir: true, dir + "/in": true, dir + "/inside": true, dir + "/link": false, dir + "/../x": false,
		"/etc/ssh": false, "/srv/web": true, "/srv/web/a": true, "/srv/website": false, "/srv": false, "/": false,
		"srv/web": false, "": false,
	} {
		if got := c.permitted(folder); got != want {
			t.Errorf("%q: got %v", folder, got)
		}
	}
	if (&Client{}).permitted("/srv/web") {
		t.Error("nothing was allowed")
	}
}

func TestAddFolders(t *testing.T) {
	c := &Client{BackupPaths: []string{"/srv"}}
	report := BackupReport{
		Sources: []Source{{Kind: kindFolder, Name: "/srv/web/data"}, {Kind: kindVolume, Name: "v"}},
		Skipped: []string{"folder /srv/web/more", "folder /srv/other"},
	}
	if err := c.addFolders(&report, []string{"/home/me"}); err == nil {
		t.Error("a folder that is not allowed was added")
	}
	if err := c.addFolders(&report, []string{"/srv/web/data", "/srv/web"}); err != nil {
		t.Fatal(err)
	}
	if len(report.Sources) != 2 || report.Sources[1] != (Source{Kind: kindFolder, Name: "/srv/web", Extra: true}) {
		t.Errorf("got %+v", report.Sources)
	}
	if len(report.Skipped) != 1 || report.Skipped[0] != "folder /srv/other" {
		t.Errorf("got %v", report.Skipped)
	}
}

func TestCheckExtraSources(t *testing.T) {
	c := &Client{BackupPaths: []string{"/srv"}}
	for source, want := range map[Source]bool{
		{Kind: kindFolder, Name: "/srv/certs", Extra: true}: true,
		{Kind: kindFolder, Name: "/srv/certs"}:              false,
		{Kind: kindFolder, Name: "/home/me", Extra: true}:   false,
		{Kind: kindVolume, Name: "other", Extra: true}:      false,
	} {
		if err := c.checkSources([]Source{source}, nil, nil); (err == nil) != want {
			t.Errorf("%+v: got %v", source, err)
		}
	}
}
