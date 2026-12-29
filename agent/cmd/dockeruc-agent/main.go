// Command dockeruc-agent reports the containers and images of a Docker host to DockerUC.
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/tfourj/DockerUC/agent/internal/core"
	"github.com/tfourj/DockerUC/agent/internal/docker"
)

var version = "dev"

const (
	stateDir   = "/var/lib/dockeruc-agent"
	binaryPath = "/usr/local/bin/dockeruc-agent"
	// Docker is read this often, and reported when something changed.
	pollInterval = 30 * time.Second
	// Without changes, a report is still sent this often.
	reportInterval = 15 * time.Minute
	// Docker restarts, for example for an upgrade, are not worth an alert.
	errorGrace = 2 * time.Minute
)

func component(client *docker.Client) core.Component {
	c := core.Component{
		Name:       "dockeruc-agent",
		Version:    version,
		Mode:       core.ModeBinary,
		TagPrefix:  "agent-v",
		Manifest:   "agent-release.json",
		StateDir:   stateDir,
		BinaryPath: binaryPath,
		UnitPath:   "/etc/systemd/system/dockeruc-agent.service",
		Unit:       fmt.Sprintf(core.UnitTemplate, "DockerUC agent", binaryPath, stateDir+" /usr/local/bin"),
		Arches:     map[string]string{"amd64": "amd64", "arm64": "arm64", "arm": "armv7"},
	}
	if dir := os.Getenv("DOCKERUC_AGENT_STATE_DIR"); dir != "" {
		c.StateDir = dir
	}
	// Set in the agent's image.
	if os.Getenv("DOCKERUC_AGENT_MODE") == string(core.ModeDocker) {
		c.Mode = core.ModeDocker
		c.CanUpdate = os.Getenv("DOCKERUC_ALLOW_UPDATES") == "true"
		c.CanBackup = os.Getenv("DOCKERUC_ALLOW_BACKUPS") == "true"
		paths, err := core.CleanPaths(strings.Split(os.Getenv("DOCKERUC_BACKUP_PATHS"), ","))
		if err != nil {
			log.Printf("DOCKERUC_BACKUP_PATHS is ignored: %v", err)
		}
		c.BackupPaths = paths
		// A container's own hostname is its id.
		c.Hostname = sync.OnceValue(func() string {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			return client.Hostname(ctx)
		})
	}
	return c
}

func main() {
	if len(os.Args) == 2 && docker.IsHelperMode(os.Args[1]) {
		if err := docker.RunHelper(os.Args[1]); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	client, err := docker.NewClient(os.Getenv("DOCKER_HOST"))
	if err != nil {
		fmt.Fprintf(os.Stderr, "error: %v\n", err)
		os.Exit(1)
	}
	core.Main(component(client), "reports Docker images to DockerUC", func(c core.Component) core.Options {
		return options(client, c)
	})
}

func options(client *docker.Client, c core.Component) core.Options {
	client.StateDir, client.ServerURL, client.BackupPaths = c.StateDir, c.ServerURL, c.BackupPaths
	r := &reporter{read: client.Inventory, now: time.Now}
	caller := core.NewCaller()
	b := &backups{client: client, caller: caller, reporter: r, allowed: c.CanBackup}
	return core.Options{
		Handlers: map[string]core.Handler{
			"refresh":           r.refresh,
			"control-container": controlContainer(client, r, c.CanUpdate),
		},
		Slow: map[string]core.SlowHandler{
			"update-container": {Run: updateContainer(client, r, c.CanUpdate)},
			"backup-project":   {Run: b.backup, Limit: backupTime},
			"restore-project":  {Run: b.restore, Limit: backupTime},
		},
		Caller:    caller,
		Connected: recoverChanges(client, c.CanUpdate || c.CanBackup),
		Loop:      r.loop,
	}
}

var errNotAllowed = errors.New("container updates are not allowed on this machine")

// updateContainer replaces a service's containers with the build the server names, if the owner allowed updates.
func updateContainer(client *docker.Client, r *reporter, allowed bool) core.Handler {
	return func(ctx context.Context, payload json.RawMessage) (core.Reply, error) {
		if !allowed {
			return core.Reply{}, errNotAllowed
		}
		var target docker.Target
		if err := json.Unmarshal(payload, &target); err != nil {
			return core.Reply{}, errors.New("the command is incomplete")
		}
		outcome, err := client.Update(ctx, target)
		if err != nil {
			log.Printf("could not update %s: %v", target.Service, err)
		}
		if _, reportErr := r.report(ctx, true); reportErr != nil {
			log.Printf("could not report after the update: %v", reportErr)
		}
		return core.Reply{Result: map[string]any{"updated": outcome.Updated, "rolledBack": outcome.RolledBack}}, err
	}
}

// controlContainer starts, stops or restarts the containers of a service.
func controlContainer(client *docker.Client, r *reporter, allowed bool) core.Handler {
	return func(ctx context.Context, payload json.RawMessage) (core.Reply, error) {
		if !allowed {
			return core.Reply{}, errNotAllowed
		}
		var target struct {
			docker.Scope
			Action string `json:"action"`
		}
		if err := json.Unmarshal(payload, &target); err != nil {
			return core.Reply{}, errors.New("the command is incomplete")
		}
		log.Printf("%s of %s requested", target.Action, target.Service)
		err := client.Control(ctx, target.Scope, target.Action)
		if _, reportErr := r.report(ctx, true); reportErr != nil {
			log.Printf("could not report after the %s: %v", target.Action, reportErr)
		}
		return core.Reply{}, err
	}
}

func recoverChanges(client *docker.Client, allowed bool) func(context.Context) {
	return func(ctx context.Context) {
		if !allowed {
			return
		}
		if err := client.Recover(ctx); err != nil {
			log.Printf("could not finish an earlier change: %v", err)
		}
	}
}

type inventoryMessage struct {
	Type      string           `json:"type"`
	Inventory docker.Inventory `json:"inventory"`
}

// reporter sends the inventory when the agent connects, when it changed and when the server asks.
type reporter struct {
	read func(context.Context) docker.Inventory
	now  func() time.Time

	mu        sync.Mutex
	send      func(any) error
	last      []byte
	sentAt    time.Time
	lastError string
	// worked is set once Docker was read, so a wrong setup is still reported at once.
	worked       bool
	failingSince time.Time
}

// report reads Docker and sends the result if it is new, or in any case with force.
func (r *reporter) report(ctx context.Context, force bool) (docker.Inventory, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	readCtx, cancel := context.WithTimeout(ctx, time.Minute)
	defer cancel()
	inv := r.read(readCtx)
	if ctx.Err() != nil {
		return inv, ctx.Err()
	}
	if inv.Error != r.lastError {
		if inv.Error != "" {
			log.Printf("cannot read Docker: %s", inv.Error)
		} else {
			log.Print("Docker can be read again")
		}
		r.lastError = inv.Error
	}
	if inv.Error == "" {
		r.worked, r.failingSince = true, time.Time{}
	} else if r.failingSince.IsZero() {
		r.failingSince = r.now()
	}
	if !force && inv.Error != "" && r.worked && r.now().Sub(r.failingSince) < errorGrace {
		return inv, nil
	}
	data, err := json.Marshal(inv)
	if err != nil {
		return inv, err
	}
	if !force && bytes.Equal(data, r.last) && r.now().Sub(r.sentAt) < reportInterval {
		return inv, nil
	}
	if r.send == nil {
		return inv, errors.New("not connected")
	}
	if err := r.send(inventoryMessage{Type: "inventory", Inventory: inv}); err != nil {
		return inv, err
	}
	r.last, r.sentAt = data, r.now()
	return inv, nil
}

func (r *reporter) loop(ctx context.Context, send func(any) error) {
	r.mu.Lock()
	r.send = send
	r.mu.Unlock()
	ticker := time.NewTicker(pollInterval)
	defer ticker.Stop()
	for force := true; ; force = false {
		if _, err := r.report(ctx, force); err != nil {
			return
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func (r *reporter) refresh(ctx context.Context, _ json.RawMessage) (core.Reply, error) {
	inv, err := r.report(ctx, true)
	if err == nil && inv.Error != "" {
		err = errors.New(inv.Error)
	}
	return core.Reply{Result: map[string]any{"services": len(inv.Items)}}, err
}
