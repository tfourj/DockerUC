package docker

import (
	"bytes"
	"context"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const liveSelectionCompose = `
services:
  app:
    image: alpine:3
    command: ["sleep", "infinity"]
    stop_grace_period: 1s
    volumes: ["data:/data", "junk:/junk"]
volumes:
  data:
  junk:
`

func TestLiveSelection(t *testing.T) {
	l := newLive(t)
	l.client.StateDir = t.TempDir()
	useHelper(t, l.dir)
	for _, dir := range []string{"extra/keep", "extra/cache"} {
		if err := os.MkdirAll(filepath.Join(l.dir, dir), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	kept := l.write(t, "extra/keep/f", "one")
	l.write(t, "extra/cache/f", "one")
	file := l.write(t, "compose.yml", liveSelectionCompose)
	run(t, "compose", "-p", "duc-live", "-f", file, "up", "-d", "--wait", "--quiet-pull")
	t.Cleanup(func() { quiet("compose", "-p", "duc-live", "down", "-v", "-t", "1") })
	sh := func(command string) string { return run(t, "exec", "duc-live-app-1", "sh", "-c", command) }
	// The names decide which of the hard links Docker lists first.
	sh("cd /data; echo linked > a.log; ln a.log b; ln a.log c; echo x > plain; echo junk > /junk/f")

	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Minute)
	defer cancel()
	scope := Scope{Project: "duc-live"}
	extra := filepath.Join(l.dir, "extra")
	opts := BackupOptions{Scope: scope, Include: []string{extra}, Exclude: []string{"*.log", "cache", "duc-live_junk"}}
	out := &memory{}
	open := func() (io.WriteCloser, error) { out = &memory{}; return out, nil }
	if _, err := l.client.Backup(ctx, opts, open); err == nil {
		t.Fatal("a folder that is not allowed was saved")
	}
	l.client.BackupPaths = []string{l.dir}
	if _, err := l.client.Backup(ctx, BackupOptions{Scope: scope, Include: []string{kept}}, open); err == nil {
		t.Error("a single file was accepted")
	} else {
		t.Log(err)
	}
	report, err := l.client.Backup(ctx, opts, open)
	if err != nil {
		t.Fatal(err)
	}
	if len(report.Sources) != 2 || len(report.Skipped) != 0 {
		t.Errorf("got %+v", report)
	}
	list := unzip(t, report.Index)
	if strings.Contains(list, "a.log") || strings.Contains(list, "cache") || !strings.Contains(list, "keep/f") {
		t.Errorf("got %s", list)
	}

	sh("echo changed > /data/b; echo changed > /data/plain; echo changed > /junk/f")
	l.write(t, "extra/keep/f", "changed")
	l.client.BackupPaths = nil
	if err := l.client.Restore(ctx, scope, nil, bytes.NewReader(out.Bytes())); err == nil {
		t.Fatal("a folder that is not allowed was restored")
	}
	l.client.BackupPaths = []string{l.dir}
	if err := l.client.Restore(ctx, scope, nil, bytes.NewReader(out.Bytes())); err != nil {
		t.Fatal(err)
	}
	if got := sh("cd /data; ls | tr '\n' ' '; cat b c plain /junk/f; stat -c %h b"); got != "b c plain linked\nlinked\nx\nchanged\n2" {
		t.Errorf("got %q", got)
	}
	if data, err := os.ReadFile(kept); err != nil || string(data) != "one" {
		t.Errorf("got %q, %v", data, err)
	}
	if _, err := os.Stat(filepath.Join(extra, "cache")); err == nil {
		t.Error("what was left out is still there")
	}
}
