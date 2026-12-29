package docker

import (
	"database/sql"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func openDatabase(t *testing.T, name string) *sql.DB {
	t.Helper()
	db, err := sql.Open("sqlite", sqliteURI(name, ""))
	if err != nil {
		t.Fatal(err)
	}
	db.SetMaxOpenConns(1)
	t.Cleanup(func() { db.Close() })
	return db
}

func execute(t *testing.T, db *sql.DB, statements ...string) {
	t.Helper()
	for _, statement := range statements {
		if _, err := db.Exec(statement); err != nil {
			t.Fatalf("%s: %v", statement, err)
		}
	}
}

func TestCopyDatabases(t *testing.T) {
	root, target := t.TempDir(), filepath.Join(t.TempDir(), "copies")
	dir := filepath.Join(root, "0", "a?b %20")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	// Its changes are still in the WAL, since it stays open.
	open := openDatabase(t, filepath.Join(dir, "open.db"))
	execute(t, open, "PRAGMA journal_mode=WAL", "CREATE TABLE t (v)", "INSERT INTO t VALUES ('kept')")
	if err := os.Link(filepath.Join(dir, "open.db"), filepath.Join(dir, "link.db")); err != nil {
		t.Fatal(err)
	}
	damaged := filepath.Join(dir, "damaged.db")
	for name, content := range map[string]string{
		damaged:                        sqliteMagic + strings.Repeat("x", 4096-len(sqliteMagic)),
		filepath.Join(dir, "text"):     strings.Repeat("x", 4096),
		filepath.Join(dir, "short.db"): sqliteMagic,
	} {
		if err := os.WriteFile(name, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := copyDatabases(root, target); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(filepath.Join(target, copiesList))
	if err != nil {
		t.Fatal(err)
	}
	var copies []databaseCopy
	if err := json.Unmarshal(data, &copies); err != nil {
		t.Fatal(err)
	}
	if len(copies) != 3 || copies[0].Path != "0/a?b %20/damaged.db" || copies[0].Error == "" || copies[1].Error != "" {
		t.Fatalf("got %+v", copies)
	}
	var value string
	copied := openDatabase(t, filepath.Join(target, copies[1].File))
	if err := copied.QueryRow("SELECT v FROM t").Scan(&value); err != nil || value != "kept" {
		t.Errorf("got %q, %v", value, err)
	}
	if copies[1].Path != "0/a?b %20/link.db" || copies[2].File != copies[1].File {
		t.Errorf("the hard link has another copy: %+v", copies)
	}
	found := databases{copies[0].Path: copies[0], copies[1].Path: copies[1]}
	if !found.partOf(copies[1].Path+"-wal") || found.partOf(copies[0].Path+"-wal") || found.partOf("0/other-wal") {
		t.Error("the wrong files are left out")
	}
}
