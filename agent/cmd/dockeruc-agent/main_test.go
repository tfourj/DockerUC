package main

import (
	"context"
	"os"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/tfourj/DockerUC/agent/internal/docker"
)

// Every command the server can send must have a handler here or be built into core.
func TestHandlersCoverServerCommands(t *testing.T) {
	src, err := os.ReadFile("../../../src/server/agents/protocol.ts")
	if err != nil {
		t.Skip("server source not available")
	}
	block := regexp.MustCompile(`COMMAND_TYPES = \[(.*?)\]`).FindSubmatch(src)
	if block == nil {
		t.Fatal("COMMAND_TYPES not found")
	}
	known := map[string]bool{"update": true, "unpair": true, "ping": true, "refresh": true}
	for _, m := range regexp.MustCompile(`"([a-z_]+)"`).FindAllSubmatch(block[1], -1) {
		if !known[string(m[1])] {
			t.Errorf("no handler for %s", m[1])
		}
	}
}

func TestReportsOnlyChanges(t *testing.T) {
	inv := docker.Inventory{DockerVersion: "29"}
	now := time.Unix(0, 0)
	sent := 0
	r := &reporter{
		read: func(context.Context) docker.Inventory { return inv },
		now:  func() time.Time { return now },
		send: func(any) error { sent++; return nil },
	}
	report := func(force bool, want int, why string) {
		t.Helper()
		if _, err := r.report(t.Context(), force); err != nil || sent != want {
			t.Fatalf("%s: sent %d, want %d (%v)", why, sent, want, err)
		}
	}
	report(true, 1, "on connect")
	report(false, 1, "unchanged")
	inv.Items = []docker.Item{{Service: "nginx"}}
	report(false, 2, "changed")
	report(true, 3, "refresh")
	now = now.Add(reportInterval)
	report(false, 4, "after the report interval")
}

func TestShortDockerOutageIsNotReported(t *testing.T) {
	inv := docker.Inventory{DockerVersion: "29"}
	now := time.Unix(1000, 0)
	sent := 0
	r := &reporter{
		read: func(context.Context) docker.Inventory { return inv },
		now:  func() time.Time { return now },
		send: func(any) error { sent++; return nil },
	}
	poll := func(want int, why string) {
		t.Helper()
		if _, err := r.report(t.Context(), false); err != nil || sent != want {
			t.Fatalf("%s: sent %d, want %d (%v)", why, sent, want, err)
		}
	}
	poll(1, "first read")
	inv.Error = "is Docker running?"
	poll(1, "restarting")
	inv.Error = ""
	now = now.Add(pollInterval)
	poll(1, "back")
	inv.Error = "is Docker running?"
	poll(1, "failing again")
	now = now.Add(errorGrace)
	poll(2, "still failing")
}

func TestRefreshStatesDockerErrors(t *testing.T) {
	r := &reporter{
		read: func(context.Context) docker.Inventory { return docker.Inventory{Error: "is Docker running?"} },
		now:  time.Now,
		send: func(any) error { return nil },
	}
	if _, err := r.refresh(t.Context(), nil); err == nil {
		t.Fatal("no error")
	}
}

func TestUnitKeepsSandbox(t *testing.T) {
	unit := component(nil).Unit
	for _, want := range []string{"ProtectSystem=strict", "NoNewPrivileges=yes",
		"ReadWritePaths=/var/lib/dockeruc-agent /usr/local/bin\n", "AF_UNIX"} {
		if !strings.Contains(unit, want) {
			t.Errorf("unit misses %q", want)
		}
	}
}
