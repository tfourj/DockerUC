package core

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"os"
	"os/signal"
	"syscall"
	"time"
)

// Main runs the command line: version, enroll, serve, status, reset and install-unit. The build function returns
// the agent options, Main fills in Component, Store and State.
func Main(c Component, description string, build func() Options) {
	log.SetFlags(0)
	usage := fmt.Sprintf(`%[1]s: %[2]s

Usage:
  %[1]s enroll --server URL --token TOKEN [--release-base URL]
  %[1]s serve
  %[1]s status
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
	fmt.Printf("Paired with DockerUC as %q\n", st.ServerName)
	return nil
}

func runServe(ctx context.Context, c Component, store *StateStore, build func() Options) error {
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
	opts := build()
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
