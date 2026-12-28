package docker

import (
	"os"
	"path/filepath"
	"testing"
)

func put(t *testing.T, content string, path ...string) {
	t.Helper()
	file := filepath.Join(path...)
	if err := os.MkdirAll(filepath.Dir(file), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(file, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func files(t *testing.T, dir string) map[string]string {
	t.Helper()
	found := map[string]string{}
	err := filepath.WalkDir(dir, func(path string, entry os.DirEntry, err error) error {
		if err != nil || entry.IsDir() {
			return err
		}
		data, err := os.ReadFile(path)
		name, _ := filepath.Rel(dir, path)
		found[name] = string(data)
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	return found
}

func TestSwap(t *testing.T) {
	root := t.TempDir()
	first := filepath.Join(root, "0")
	put(t, "new", first, "app.db")
	put(t, "later", first, "sub", "added")
	put(t, "old", first, stagedDir, "app.db")
	if err := os.Chmod(filepath.Join(first, stagedDir), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := runHelper(root, HelperSwap); err != nil {
		t.Fatal(err)
	}
	if got := files(t, first); len(got) != 1 || got["app.db"] != "old" {
		t.Errorf("got %v", got)
	}
	if info, _ := os.Stat(first); info.Mode().Perm() != 0o700 {
		t.Errorf("mode is %v", info.Mode())
	}
}

// A volume that cannot be replaced leaves all of them as they were.
func TestSwapFailure(t *testing.T) {
	root := t.TempDir()
	first, second := filepath.Join(root, "0"), filepath.Join(root, "1")
	put(t, "new", first, "app.db")
	put(t, "keep", first, "other")
	put(t, "old", first, stagedDir, "app.db")
	put(t, "new", second, "app.db")
	if err := runHelper(root, HelperSwap); err == nil {
		t.Fatal("a volume without restored data was accepted")
	}
	if err := runHelper(root, HelperClean); err != nil {
		t.Fatal(err)
	}
	if got := files(t, first); len(got) != 2 || got["app.db"] != "new" || got["other"] != "keep" {
		t.Errorf("first volume has %v", got)
	}
	if got := files(t, second); len(got) != 1 || got["app.db"] != "new" {
		t.Errorf("second volume has %v", got)
	}
}

func TestSystemPaths(t *testing.T) {
	for path, want := range map[string]bool{
		"/": true, "/var/run/docker.sock": true, "/etc/localtime": true, "/srv/app": false, "/etcetera": false,
	} {
		if isSystemPath(path) != want {
			t.Errorf("%s: want %v", path, want)
		}
	}
}
