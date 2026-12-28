package docker

import (
	"archive/tar"
	"compress/gzip"
	"encoding/json"
	"io"
	"os"
	"path"
	"path/filepath"
	"slices"
	"testing"
)

const liveFilesCompose = `
services:
  app:
    image: alpine:3.22
    command: ["sleep", "infinity"]
    stop_grace_period: 1s
`

// readFilesOf returns the compose files in a backup.
func readFilesOf(t *testing.T, backup *memory) map[string]string {
	t.Helper()
	zip, err := gzip.NewReader(backup)
	if err != nil {
		t.Fatal(err)
	}
	r := tar.NewReader(zip)
	for _, want := range []string{sourcesFile, filesFile} {
		if header, err := r.Next(); err != nil || header.Name != want {
			t.Fatalf("got %v, %v instead of %s", header, err, want)
		}
	}
	var files []File
	if err := json.NewDecoder(r).Decode(&files); err != nil {
		t.Fatal(err)
	}
	out := map[string]string{}
	for _, file := range files {
		out[file.Path] = string(file.Data)
	}
	return out
}

func TestLiveBackupWithoutData(t *testing.T) {
	l := newLive(t)
	file := l.write(t, "compose.yml", liveFilesCompose)
	run(t, "compose", "-p", "duc-live", "-f", file, "up", "-d", "--quiet-pull")
	backUp := func(project string) (*memory, BackupReport) {
		t.Helper()
		out := &memory{}
		opts := BackupOptions{Scope: Scope{Project: project}}
		report, err := l.client.Backup(t.Context(), opts, func() (io.WriteCloser, error) { return out, nil })
		if err != nil {
			t.Fatal(err)
		}
		return out, report
	}

	out, report := backUp("duc-live")
	if !out.closed || len(report.Sources) != 0 || len(report.Skipped) != 0 || !slices.Equal(report.Files, []string{file}) {
		t.Errorf("got %+v", report)
	}
	if got := readFilesOf(t, out)[file]; got != liveFilesCompose {
		t.Errorf("got %q", got)
	}

	// Coolify runs Compose for apps in a container of its own, so the noted path does not exist.
	const project, noted = "duc-live-coolify", "/artifacts/duc-live/docker-compose.yaml"
	run(t, "run", "-d", "--name", project, "--label", "coolify.managed=true",
		"--label", "com.docker.compose.project="+project, "--label", "com.docker.compose.service=app",
		"--label", "com.docker.compose.project.working_dir="+path.Dir(noted),
		"--label", "com.docker.compose.project.config_files="+noted, "alpine:3.22", "sleep", "infinity")
	t.Cleanup(func() { quiet("rm", "-f", project) })
	coolifyRoot = filepath.Join(t.TempDir(), "coolify")
	t.Cleanup(func() { coolifyRoot = "/data/coolify" })
	out, report = backUp(project)
	if out.closed || len(report.Files) != 0 || !slices.Equal(report.Skipped, []string{"compose file " + noted}) {
		t.Errorf("got %+v", report)
	}
	dir := filepath.Join(coolifyRoot, "applications", project)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	for name, content := range map[string]string{"docker-compose.yaml": "services: {}", ".env": "A=1"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	out, report = backUp(project)
	files := readFilesOf(t, out)
	if len(report.Skipped) != 0 || files[dir+"/docker-compose.yaml"] != "services: {}" || files[dir+"/.env"] != "A=1" {
		t.Errorf("got %+v, %v", report, files)
	}
	if left := run(t, "ps", "-aq", "--filter", "label="+helperLabel); left != "" {
		t.Errorf("helpers are left: %s", left)
	}
}
