package docker

import (
	"archive/tar"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"

	"modernc.org/sqlite"
)

// A SQLite database that is copied file by file while a container writes to it can be broken. When containers keep
// running, the helper therefore lets SQLite copy each database first, and the backup takes those copies. The helper
// mounts the volumes read-only, so it can neither change a database nor leave files next to it.

const (
	copiesRoot = "/dockeruc-copies"
	copiesList = "list.json"
	// sqliteMagic is how every SQLite database starts.
	sqliteMagic = "SQLite format 3\x00"
	// spareBytes stay free on the disk of Docker, which holds the copies until the backup is done.
	spareBytes = 1 << 30
)

// sqliteSuffixes belong to the files with recent changes next to a database. A copy has them included.
var sqliteSuffixes = []string{"-wal", "-shm", "-journal"}

// databaseCopy is what became of one database.
type databaseCopy struct {
	// Path starts with the index of the source, like the names in the backup.
	Path string `json:"path"`
	// File is the name of the copy.
	File string `json:"file"`
	Size int64  `json:"size"`
	// Error tells why there is no copy.
	Error string `json:"error"`
}

// copyDatabases copies the databases below root and writes a list of them.
func copyDatabases(root, target string) error {
	if err := os.MkdirAll(target, 0o700); err != nil {
		return err
	}
	found, err := findDatabases(root)
	if err != nil {
		return err
	}
	copies := []databaseCopy{}
	for i, names := range found {
		file := strconv.Itoa(i)
		main := mainName(names)
		size, err := copyDatabase(main, filepath.Join(target, file))
		if err != nil {
			_ = os.Remove(filepath.Join(target, file))
			if isUnused(main) {
				continue
			}
		}
		for _, name := range names {
			relative, relErr := filepath.Rel(root, name)
			if relErr != nil {
				return relErr
			}
			entry := databaseCopy{Path: relative, File: file, Size: size}
			if err != nil {
				entry = databaseCopy{Path: relative, Error: err.Error()}
			}
			copies = append(copies, entry)
		}
	}
	data, err := json.Marshal(copies)
	if err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(target, copiesList), data, 0o600)
}

// findDatabases returns the databases below root, each with all its names, since a file can have hard links.
func findDatabases(root string) (found [][]string, err error) {
	type inode struct{ device, number uint64 }
	known := map[inode]int{}
	err = filepath.WalkDir(root, func(name string, entry fs.DirEntry, err error) error {
		// What cannot be read, or is gone again, is up to the backup itself.
		if err != nil {
			return nil
		}
		if entry.IsDir() && (entry.Name() == stagedDir || entry.Name() == replacedDir) {
			return filepath.SkipDir
		}
		if !entry.Type().IsRegular() || !isSQLite(name, entry) {
			return nil
		}
		if info, err := entry.Info(); err == nil {
			if stat, ok := info.Sys().(*syscall.Stat_t); ok && stat.Nlink > 1 {
				id := inode{uint64(stat.Dev), uint64(stat.Ino)}
				if i, ok := known[id]; ok {
					found[i] = append(found[i], name)
					return nil
				}
				known[id] = len(found)
			}
		}
		found = append(found, []string{name})
		return nil
	})
	return found, err
}

// mainName is the name that programs use for a database. SQLite only finds recent changes next to that one.
func mainName(names []string) string {
	for _, name := range names {
		for _, suffix := range sqliteSuffixes {
			if _, err := os.Stat(name + suffix); err == nil {
				return name
			}
		}
	}
	return names[0]
}

func isSQLite(name string, entry fs.DirEntry) bool {
	info, err := entry.Info()
	// Pages have at least 512 bytes, which spares opening most other files.
	if err != nil || info.Size() < 512 || info.Size()%512 != 0 {
		return false
	}
	return strings.HasPrefix(string(readHeader(name)), sqliteMagic)
}

func readHeader(name string) []byte {
	file, err := os.Open(name)
	if err != nil {
		return nil
	}
	defer file.Close()
	header := make([]byte, 20)
	n, _ := io.ReadFull(file, header)
	return header[:n]
}

// isUnused reports whether nothing has a database in WAL mode open, which shows in a missing index of the WAL. SQLite
// cannot open it without writing, and its files can be copied as they are.
func isUnused(name string) bool {
	header := readHeader(name)
	if len(header) < 20 || header[18] != 2 {
		return false
	}
	_, err := os.Stat(name + "-shm")
	return errors.Is(err, os.ErrNotExist)
}

func sqliteURI(name, query string) string {
	return (&url.URL{Scheme: "file", Path: name, RawQuery: query}).String()
}

// copyDatabase makes a consistent copy with SQLite's own backup function and checks it.
func copyDatabase(name, target string) (int64, error) {
	info, err := os.Stat(name)
	if err != nil {
		return 0, err
	}
	var disk syscall.Statfs_t
	if err := syscall.Statfs(filepath.Dir(target), &disk); err != nil {
		return 0, err
	}
	if uint64(disk.Bavail)*uint64(disk.Bsize) < uint64(info.Size())+spareBytes {
		return 0, errors.New("not enough free disk space for a copy")
	}
	if err := backUpDatabase(name, target); err != nil {
		return 0, err
	}
	if err := checkDatabase(target); err != nil {
		return 0, err
	}
	copied, err := os.Stat(target)
	if err != nil {
		return 0, err
	}
	return copied.Size(), nil
}

func backUpDatabase(name, target string) error {
	db, err := sql.Open("sqlite", sqliteURI(name, "mode=ro&_pragma=busy_timeout(30000)"))
	if err != nil {
		return err
	}
	defer db.Close()
	conn, err := db.Conn(context.Background())
	if err != nil {
		return err
	}
	defer conn.Close()
	return conn.Raw(func(driver any) error {
		source, ok := driver.(interface {
			NewBackup(string) (*sqlite.Backup, error)
		})
		if !ok {
			return errors.New("SQLite cannot make backups")
		}
		backup, err := source.NewBackup(sqliteURI(target, ""))
		if err != nil {
			return err
		}
		// All pages in one step see the same state, also when the database changes all the time.
		_, err = backup.Step(-1)
		return errors.Join(err, backup.Finish())
	})
}

func checkDatabase(name string) error {
	db, err := sql.Open("sqlite", sqliteURI(name, ""))
	if err != nil {
		return err
	}
	defer db.Close()
	var result string
	if err := db.QueryRow("PRAGMA quick_check(1)").Scan(&result); err != nil {
		return err
	}
	if result != "ok" {
		return fmt.Errorf("the database is damaged: %s", result)
	}
	return nil
}

// databases are the copies in a helper, by the path of the original.
type databases map[string]databaseCopy

// partOf reports whether a file only holds changes that the copy of its database has already.
func (d databases) partOf(name string) bool {
	return slices.ContainsFunc(sqliteSuffixes, func(suffix string) bool {
		base, ok := strings.CutSuffix(name, suffix)
		return ok && d[base].File != ""
	})
}

// prepareDatabases has the helper copy all databases. It returns the copies, and what could not be copied safely.
func (c *Client) prepareDatabases(ctx context.Context, helper string, sources []Source, exclude exclusions) (
	databases, []string, error) {
	if err := c.finishHelper(ctx, helper); err != nil {
		return nil, nil, err
	}
	_, data, err := c.readFile(ctx, helper, copiesRoot+"/"+copiesList)
	if err != nil {
		return nil, nil, err
	}
	var copies []databaseCopy
	if err := json.Unmarshal(data, &copies); err != nil {
		return nil, nil, err
	}
	found, unsafe := databases{}, []string{}
	for _, entry := range copies {
		index, rest, _ := strings.Cut(entry.Path, "/")
		name := entry.Path
		if i, err := strconv.Atoi(index); err == nil && i < len(sources) {
			name = path.Join(sources[i].Name, rest)
			if exclude.file(sources[i], entry.Path) {
				continue
			}
		}
		if entry.Error == "" {
			found[entry.Path] = entry
			continue
		}
		unsafe = append(unsafe, fmt.Sprintf("safe copy of database %s (%s)", name, entry.Error))
	}
	return found, unsafe, nil
}

// holds reports whether an entry is a database with a copy, or a hard link to one.
func (d databases) holds(header *tar.Header) bool {
	switch header.Typeflag {
	case tar.TypeReg:
		return d[header.Name].File != ""
	case tar.TypeLink:
		return d[header.Linkname].File != ""
	}
	return false
}

// writeDatabases adds the copies under the names and with the owners of the originals. Docker locks the helper while it
// reads a volume from it, so this has to wait for the end of that.
func (c *Client) writeDatabases(ctx context.Context, helper string, copies databases, headers []*tar.Header,
	w *tar.Writer, listed *listing) error {
	for _, header := range headers {
		if header.Typeflag == tar.TypeLink {
			if err := w.WriteHeader(header); err != nil {
				return err
			}
		} else if err := c.writeDatabase(ctx, helper, copies[header.Name], header, w); err != nil {
			return err
		}
		listed.add(header)
	}
	return nil
}

func (c *Client) writeDatabase(ctx context.Context, helper string, entry databaseCopy, header *tar.Header,
	w *tar.Writer) error {
	file := url.QueryEscape(copiesRoot + "/" + entry.File)
	resp, err := c.request(ctx, http.MethodGet, "/containers/"+url.PathEscape(helper)+"/archive?path="+file, nil)
	if err != nil {
		return fmt.Errorf("could not read the copy of a database: %w", err)
	}
	defer resp.Body.Close()
	r := tar.NewReader(resp.Body)
	if _, err := r.Next(); err != nil {
		return fmt.Errorf("could not read the copy of a database: %w", err)
	}
	header.Size = entry.Size
	if err := w.WriteHeader(header); err != nil {
		return err
	}
	_, err = io.Copy(writerOnly{w}, readerOnly{r})
	return err
}
