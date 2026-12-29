package docker

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

type memory struct {
	bytes.Buffer
	closed bool
}

func (m *memory) Close() error { m.closed = true; return nil }

const liveBackupCompose = `
services:
  app:
    image: ` + liveRegistry + `/duc-live/app:latest
    stop_grace_period: 1s
    volumes: ["data:/data", "./folder:/folder", "./:/config:ro"]
  db:
    image: postgres:17-alpine
    environment: { POSTGRES_HOST_AUTH_METHOD: trust }
    volumes: ["db:/var/lib/postgresql/data"]
    healthcheck: { test: ["CMD", "pg_isready", "-U", "postgres", "-h", "127.0.0.1"], interval: 1s, retries: 30 }
volumes:
  data:
  db:
`

func TestLiveBackup(t *testing.T) {
	l := newLive(t)
	l.client.StateDir = t.TempDir()
	useHelper(t, l.dir)

	first := l.publish(t, "1", serve)
	l.write(t, "note", "")
	if err := os.Mkdir(filepath.Join(l.dir, "folder"), 0o755); err != nil {
		t.Fatal(err)
	}
	l.write(t, "folder/f", "one")
	file := l.write(t, "compose.yml", liveBackupCompose)
	env := l.write(t, ".env", "SECRET=x\n")
	run(t, "compose", "-p", "duc-live", "-f", file, "up", "-d", "--wait", "--quiet-pull")
	// Compose does not know it as anonymous any more once the container was replaced.
	anonymous := run(t, "inspect", "--format",
		`{{range .Mounts}}{{if eq .Destination "/anonymous"}}{{.Name}}{{end}}{{end}}`, "duc-live-app-1")
	t.Cleanup(func() {
		quiet("compose", "-p", "duc-live", "down", "-v", "-t", "1")
		quiet("volume", "rm", anonymous)
	})
	const app, db = "duc-live-app-1", "duc-live-db-1"
	sh := func(command string) string { return run(t, "exec", app, "sh", "-c", command) }
	sql := func(query string) string { return run(t, "exec", db, "psql", "-U", "postgres", "-Atc", query) }
	started := func() string {
		return run(t, "inspect", "--format", "{{.State.StartedAt}} {{.State.Running}}", app, db)
	}
	sh("cd /data; echo one > a; ln a hard; ln -s a soft; mkdir -p sub/deep; echo x > sub/deep/x; " +
		"chown -R 1234:5678 sub; chmod 750 sub; chown 1234 /data; head -c 40000000 /dev/urandom > big")
	const state = "cd /data; ls -lanR . | grep -v total | sed -E 's/[A-Z][a-z]+ +[0-9]+ [0-9:]+ (\\.+)$/\\1/'; md5sum big; cat /version hard; readlink soft"
	before := sh(state)
	sql("create table t as select generate_series(1, 5000) as id")

	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Minute)
	defer cancel()
	scope := Scope{Project: "duc-live"}
	backUp := func(opts BackupOptions) *memory {
		t.Helper()
		opts.Scope = scope
		out := &memory{}
		report, err := l.client.Backup(ctx, opts, func() (io.WriteCloser, error) { return out, nil })
		if err != nil || !out.closed {
			t.Fatalf("got %+v, %v", report, err)
		}
		want := 2
		if opts.Folders {
			want = 3
		}
		// The volume for /anonymous of the image is included.
		if len(report.Sources) != want+1 || len(report.Skipped) != 3-want {
			t.Errorf("got %+v", report)
		}
		if !slices.Equal(report.Files, []string{file, env}) {
			t.Errorf("got files %v", report.Files)
		}
		if list := unzip(t, report.Index); !strings.Contains(list, `/sub/deep/x","file",2,`) {
			t.Errorf("the list of files is incomplete: %.500s", list)
		}
		return out
	}

	was := started()
	online := backUp(BackupOptions{})
	if started() != was {
		t.Error("the containers were interrupted")
	}
	backup := backUp(BackupOptions{Stop: true, Folders: true})
	if now := started(); now == was || strings.Contains(now, "false") {
		t.Errorf("the containers were not restarted: %s", now)
	}
	time.Sleep(2 * time.Second)

	image := liveRegistry + "/duc-live/app:latest"
	second := l.publish(t, "2", serve)
	if _, err := l.client.Update(ctx, Target{Project: "duc-live", Service: "app", Image: image, Digest: second}); err != nil {
		t.Fatal(err)
	}
	change := func() {
		sh("cd /data; rm -r a sub; echo later > new; chown 0 /data; echo two > /folder/f; echo later > /folder/new")
		sql("delete from t where id > 10; create table later (id int)")
	}
	change()
	changed := sh(state)
	images := []ServiceImage{{Service: "app", Image: image, Digest: first}}

	// A backup that is cut off or damaged changes nothing and stops nothing.
	was = started()
	for _, damaged := range [][]byte{backup.Bytes()[:backup.Len()/2], backup.Bytes()[:backup.Len()-4]} {
		if err := l.client.Restore(ctx, scope, images, bytes.NewReader(damaged)); err == nil {
			t.Fatal("a damaged backup was restored")
		} else {
			t.Log(err)
		}
	}
	if started() != was || sh(state) != changed || sql("select count(*) from t") != "10" {
		t.Error("a damaged backup changed something")
	}
	if tagged := run(t, "image", "inspect", "--format", "{{.Id}}", image); tagged != run(t, "inspect", "--format",
		"{{.Image}}", app) {
		t.Error("the tag was moved")
	}

	for name, source := range map[string]*memory{"stopped": backup, "online": online} {
		if err := l.client.Restore(ctx, scope, images, bytes.NewReader(source.Bytes())); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		run(t, "compose", "-p", "duc-live", "-f", file, "up", "-d", "--wait", "--pull", "never")
		if after := sh(state); after != before {
			t.Errorf("%s: files differ\nbefore %s\nafter  %s", name, before, after)
		}
		if got := sql("select count(*), to_regclass('later') is null from t"); got != "5000|t" {
			t.Errorf("%s: database has %s", name, got)
		}
		if name == "stopped" {
			if got := sh("cat /folder/*"); got != "one" {
				t.Errorf("folder has %q", got)
			}
		}
		sh("test ! -e /data/" + stagedDir + " && test ! -e /data/" + replacedDir)
		if _, err := l.client.Update(ctx, Target{Project: "duc-live", Service: "app", Image: image, Digest: second}); err != nil {
			t.Fatal(err)
		}
		change()
	}

	for _, action := range []string{"stop", "start", "restart"} {
		if err := l.client.Control(ctx, Scope{"duc-live", "app"}, action); err != nil {
			t.Fatal(err)
		}
		running := run(t, "inspect", "--format", "{{.State.Running}}", app)
		if (running == "true") == (action == "stop") {
			t.Errorf("%s: running is %s", action, running)
		}
	}
	if err := l.client.Control(ctx, Scope{"duc-live", "app"}, "kill"); err == nil {
		t.Error("an unknown action was accepted")
	}

	// An agent that was stopped during a backup starts the containers again.
	ids, _ := json.Marshal([]string{run(t, "inspect", "--format", "{{.Id}}", app)})
	if err := os.WriteFile(l.client.stoppedFile(), ids, 0o600); err != nil {
		t.Fatal(err)
	}
	run(t, "stop", "-t", "1", app)
	if err := l.client.Recover(ctx); err != nil || run(t, "inspect", "--format", "{{.State.Running}}", app) != "true" {
		t.Errorf("not recovered: %v", err)
	}
	if left := run(t, "ps", "-aq", "--filter", "label="+helperLabel); left != "" {
		t.Errorf("helpers are left: %s", left)
	}
}
