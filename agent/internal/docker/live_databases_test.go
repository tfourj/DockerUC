package docker

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

// writer moves money between accounts without a pause, as a user without rights to repair anything. The total never
// changes and the balances are spread over many pages, so a copy that mixes two states has another total.
const writer = `
import os, random, sqlite3, sys, threading
os.umask(0o077)
def work(name, mode):
    db = sqlite3.connect("/data/" + name, timeout=20, isolation_level=None)
    db.execute("pragma journal_mode=" + mode)
    db.execute("pragma synchronous=off")
    db.execute("pragma wal_autocheckpoint=50")
    db.execute("create table if not exists t (id integer primary key, v integer, pad blob)")
    if not db.execute("select count(*) from t").fetchone()[0]:
        db.execute("begin")
        db.executemany("insert into t values (?, 100, randomblob(900))", [(i,) for i in range(20000)])
        db.execute("commit")
    if not os.path.exists("/data/link-" + name): os.link("/data/" + name, "/data/link-" + name)
    open("/data/" + name + ".ready", "w").close()
    while True:
        db.execute("begin immediate")
        for _ in range(20):
            a, b = random.randrange(20000), random.randrange(20000)
            db.execute("update t set v = v - 1 where id = ?", (a,))
            db.execute("update t set v = v + 1 where id = ?", (b,))
        db.execute("commit")
def run(*args):
    try: work(*args)
    except BaseException as e:
        print("WRITER FAILED", args, repr(e), flush=True)
        os._exit(1)
for args in (("wal.db", "wal"), ("journal.db", "delete")):
    threading.Thread(target=run, args=args).start()
`

const liveDatabasesCompose = `
services:
  app:
    image: python:3-alpine
    init: true
    user: "1234:1234"
    command: ["python", "/config/writer.py"]
    stop_grace_period: 1s
    volumes: ["data:/data", "./:/config:ro"]
volumes:
  data:
`

// extract writes the databases of an archive to a directory and returns the names of all files.
func extract(t *testing.T, in io.Reader, dir string) (names []string) {
	t.Helper()
	for r := tar.NewReader(in); ; {
		header, err := r.Next()
		if errors.Is(err, io.EOF) {
			return names
		}
		if err != nil {
			t.Fatal(err)
		}
		names = append(names, header.Name)
		if header.Typeflag == tar.TypeLink {
			from := filepath.Join(dir, path.Base(header.Linkname))
			if err := os.Link(from, filepath.Join(dir, path.Base(header.Name))); err != nil {
				t.Fatal(err)
			}
			continue
		}
		if header.Typeflag != tar.TypeReg || !strings.Contains(header.Name, ".db") {
			continue
		}
		data, err := io.ReadAll(r)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, path.Base(header.Name)), data, 0o600); err != nil {
			t.Fatal(err)
		}
	}
}

// broken tells what is wrong with a copy of a database.
func broken(t *testing.T, name string) string {
	db := openDatabase(t, name)
	defer db.Close()
	var check string
	var total, count int
	if err := db.QueryRow("pragma integrity_check(1)").Scan(&check); err != nil || check != "ok" {
		return fmt.Sprintf("%s %v", check, err)
	}
	if err := db.QueryRow("select sum(v), count(*) from t").Scan(&total, &count); err != nil {
		return err.Error()
	}
	if total != 2_000_000 || count != 20_000 {
		return fmt.Sprintf("%d accounts have %d", count, total)
	}
	return ""
}

func TestLiveDatabases(t *testing.T) {
	l := newLive(t)
	l.client.StateDir = t.TempDir()
	useHelper(t, l.dir)
	l.write(t, "writer.py", writer)
	file := l.write(t, "compose.yml", liveDatabasesCompose)
	run(t, "compose", "-p", "duc-live", "-f", file, "run", "--rm", "--quiet-pull", "-u", "0", "app", "chmod", "777", "/data")
	run(t, "compose", "-p", "duc-live", "-f", file, "up", "-d")
	t.Cleanup(func() { quiet("compose", "-p", "duc-live", "down", "-v", "-t", "1") })
	const app = "duc-live-app-1"
	alive := func() {
		t.Helper()
		if logs := run(t, "logs", app); logs != "" || run(t, "inspect", "-f", "{{.State.Running}}", app) != "true" {
			t.Fatalf("the app failed: %s", logs)
		}
	}
	ready := func() {
		t.Helper()
		for range 40 {
			if exec.Command("docker", "exec", app, "ls", "/data/wal.db.ready", "/data/journal.db.ready").Run() == nil {
				return
			}
			time.Sleep(500 * time.Millisecond)
		}
		t.Fatal("the databases were not created: " + run(t, "logs", app))
	}
	ready()
	ctx, cancel := context.WithTimeout(t.Context(), 90*time.Second)
	defer cancel()
	names := []string{"wal.db", "journal.db"}

	var last []byte
	plain := 0
	for i := range 6 {
		out := &memory{}
		opts := BackupOptions{Scope: Scope{Project: "duc-live"}}
		report, err := l.client.Backup(ctx, opts, func() (io.WriteCloser, error) { return out, nil })
		if err != nil || len(report.Skipped) != 0 {
			t.Fatalf("got %+v, %v", report.Skipped, err)
		}
		last = out.Bytes()
		zip, err := gzip.NewReader(bytes.NewReader(last))
		if err != nil {
			t.Fatal(err)
		}
		dir := t.TempDir()
		saved := extract(t, zip, dir)
		if !slices.Contains(saved, "0/wal.db") || slices.Contains(saved, "0/wal.db-wal") {
			t.Fatalf("got %v", saved)
		}
		for _, name := range names {
			if problem := broken(t, filepath.Join(dir, name)); problem != "" {
				t.Errorf("backup %d of %s: %s", i, name, problem)
			}
		}

		// For comparison, the files as Docker reads them.
		resp, err := l.client.request(ctx, "GET", "/containers/"+app+"/archive?path=/data", nil)
		if err != nil {
			t.Fatal(err)
		}
		raw := t.TempDir()
		extract(t, resp.Body, raw)
		resp.Body.Close()
		for _, name := range names {
			if broken(t, filepath.Join(raw, name)) != "" {
				plain++
			}
		}
		alive()
	}
	t.Logf("%d of 12 plain copies were broken", plain)
	if owners := run(t, "exec", app, "sh", "-c", "find /data ! -user 1234 ! -path /data"); owners != "" {
		t.Errorf("files of another user: %s", owners)
	}

	if err := l.client.Restore(ctx, Scope{Project: "duc-live"}, nil, bytes.NewReader(last)); err != nil {
		t.Fatal(err)
	}
	ready()
	time.Sleep(time.Second)
	alive()
	run(t, "stop", "-t", "1", app)
	for _, name := range names {
		text := run(t, "run", "--rm", "-v", "duc-live_data:/data", "python:3-alpine", "python", "-c",
			"import sqlite3; d = sqlite3.connect('/data/"+name+"'); "+
				"print(*d.execute('pragma integrity_check').fetchone(), *d.execute('select sum(v) from t').fetchone())")
		if text != "ok 2000000" {
			t.Errorf("restored %s: %s", name, text)
		}
	}
	if left := run(t, "ps", "-aq", "--filter", "label="+helperLabel); left != "" {
		t.Errorf("helpers are left: %s", left)
	}
}
