package core

import (
	"cmp"
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"os"
	"os/signal"
	"path"
	"strings"
	"syscall"
	"time"
)

// Main runs the command line: version, enroll, serve, status, allow-updates, allow-backups, allow-backup-paths,
// reset and install-unit. The build function returns the agent options, Main fills in Component, Store and State.
func Main(c Component, description string, build func(Component) Options) {
	log.SetFlags(0)
	usage := fmt.Sprintf(`%[1]s: %[2]s

Usage:
  %[1]s enroll --server URL --token TOKEN [--allow-updates] [--allow-backups]
         [--release-base URL]
  %[1]s serve
  %[1]s status
  %[1]s allow-updates on|off
  %[1]s allow-backups on|off
  %[1]s allow-backup-paths FOLDER...|off
  %[1]s reset --confirm
  %[1]s install-unit
  %[1]s version
`, c.Name, description)
	if len(os.Args) < 2 {
		fmt.Fprint(os.Stderr, usage)
		os.Exit(2)
	}
	store := &StateStore{Dir: c.StateDir}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	var err error
	switch os.Args[1] {
	case "version":
		fmt.Println(c.VersionLine(c.Version))
	case "enroll":
		err = runEnroll(ctx, c, store, os.Args[2:])
	case "serve":
		err = runServe(ctx, c, store, build)
	case "status":
		err = runStatus(c, store)
	case "allow-updates":
		err = runAllow(c, store, os.Args[2:], "updates", func(st *PersistedState, on bool) { st.AllowUpdates = on })
	case "allow-backups":
		err = runAllow(c, store, os.Args[2:], "backups", func(st *PersistedState, on bool) { st.AllowBackups = on })
	case "allow-backup-paths":
		err = runAllowPaths(c, store, os.Args[2:])
	case "reset":
		err = runReset(store, os.Args[2:])
	case "install-unit":
		err = InstallUnit(c)
	default:
		fmt.Fprint(os.Stderr, usage)
		os.Exit(2)
	}
	if err != nil && !errors.Is(err, context.Canceled) {
		fmt.Fprintf(os.Stderr, "error: %v\n", err)
		os.Exit(1)
	}
}

func runEnroll(ctx context.Context, c Component, store *StateStore, args []string) error {
	fs := flag.NewFlagSet("enroll", flag.ContinueOnError)
	server := fs.String("server", "", "DockerUC base URL")
	token := fs.String("token", "", "one-time install token")
	releaseBase := fs.String("release-base", DefaultReleaseBase,
		"GitHub releases page, or an HTTPS directory with one release")
	allowUpdates := fs.Bool("allow-updates", false, "let DockerUC update containers on this machine")
	allowBackups := fs.Bool("allow-backups", false, "let DockerUC back up and restore the data of containers")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *token == "" {
		return errors.New("--token is required")
	}
	st, err := enroll(ctx, c, store, *server, *token, *releaseBase)
	if err != nil {
		return err
	}
	if *allowUpdates || *allowBackups {
		st.AllowUpdates, st.AllowBackups = *allowUpdates, *allowBackups
		if err := store.Save(st); err != nil {
			return err
		}
	}
	fmt.Printf("Paired with DockerUC as %q\n", st.ServerName)
	return nil
}

func runServe(ctx context.Context, c Component, store *StateStore, build func(Component) Options) error {
	log.Printf("%s %s starting", c.Name, c.Version)
	st, err := store.Load()
	if err != nil && !errors.Is(err, ErrNotPaired) {
		return err
	}
	if c.Mode == ModeDocker {
		if st, err = enrollFromEnv(ctx, c, store, st); err != nil {
			return err
		}
	} else if st == nil {
		log.Print("agent is not paired. Run the install command from the DockerUC UI.")
		return nil
	} else if repairUnit(c) {
		// Non-zero exit makes systemd (Restart=on-failure) start the agent again under the new file.
		os.Exit(75)
	}
	if c.BinaryPath, err = os.Executable(); err != nil {
		return err
	}
	// In a container this comes from its environment.
	c.CanUpdate = c.CanUpdate || (c.Mode == ModeBinary && st.AllowUpdates)
	c.CanBackup = c.CanBackup || (c.Mode == ModeBinary && st.AllowBackups)
	if c.Mode == ModeBinary {
		c.BackupPaths = st.BackupPaths
	}
	c.ServerURL = st.ServerURL
	opts := build(c)
	opts.Component, opts.Store, opts.State = c, store, st
	a, err := NewAgent(opts)
	if err != nil {
		return err
	}
	a.Run(ctx)
	return nil
}

func runStatus(c Component, store *StateStore) error {
	st, err := store.Load()
	if errors.Is(err, ErrNotPaired) {
		fmt.Println("Not paired")
		return nil
	}
	if err != nil {
		return err
	}
	fmt.Printf("Version:  %s\nServer:   %s\nName:     %s\nAgent ID: %s\nPaired:   %s\n",
		c.Version, st.ServerURL, st.ServerName, st.AgentID, time.UnixMilli(st.EnrolledAt).Format(time.RFC3339))
	return nil
}

// runAllow turns a permission on or off. what is "updates" or "backups".
func runAllow(c Component, store *StateStore, args []string, what string, set func(*PersistedState, bool)) error {
	if c.Mode == ModeDocker {
		return fmt.Errorf("set DOCKERUC_ALLOW_%s in the compose file instead", strings.ToUpper(what))
	}
	if len(args) != 1 || (args[0] != "on" && args[0] != "off") {
		return errors.New("say on or off")
	}
	st, err := store.Load()
	if err != nil {
		return err
	}
	set(st, args[0] == "on")
	if err := store.Save(st); err != nil {
		return err
	}
	fmt.Printf("Container %s are %s. Apply it with: systemctl restart %s\n", what, args[0], c.Name)
	return nil
}

// runAllowPaths replaces the list of folders that scripts may add to backups.
func runAllowPaths(c Component, store *StateStore, args []string) error {
	if c.Mode == ModeDocker {
		return errors.New("set DOCKERUC_BACKUP_PATHS in the compose file instead")
	}
	if len(args) == 0 {
		return errors.New("name the folders, or say off")
	}
	var paths []string
	if len(args) != 1 || args[0] != "off" {
		var err error
		if paths, err = CleanPaths(args); err != nil {
			return err
		}
	}
	st, err := store.Load()
	if err != nil {
		return err
	}
	st.BackupPaths = paths
	if err := store.Save(st); err != nil {
		return err
	}
	fmt.Printf("Scripts may add these folders to backups: %s. Apply it with: systemctl restart %s\n",
		cmp.Or(strings.Join(paths, ", "), "none"), c.Name)
	return nil
}

// CleanPaths checks folders that the owner allows.
func CleanPaths(folders []string) ([]string, error) {
	var paths []string
	for _, folder := range folders {
		if folder = strings.TrimSpace(folder); folder == "" {
			continue
		}
		if folder = path.Clean(folder); !path.IsAbs(folder) || folder == "/" {
			return nil, fmt.Errorf("%s is not the full path of a folder", folder)
		}
		paths = append(paths, folder)
	}
	return paths, nil
}

func runReset(store *StateStore, args []string) error {
	if len(args) == 0 || args[0] != "--confirm" {
		return errors.New("this removes the pairing; run again with --confirm")
	}
	if err := store.Remove(); err != nil {
		return err
	}
	fmt.Println("Pairing removed. Stop the service or pair again from the DockerUC UI.")
	return nil
}
