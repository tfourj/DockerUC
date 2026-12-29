package core

import (
	"fmt"
	"runtime"
)

// Mode is how the agent was installed.
type Mode string

const (
	// ModeBinary is a systemd service that updates itself.
	ModeBinary Mode = "binary"
	// ModeDocker is a container, updated by pulling its image.
	ModeDocker Mode = "docker"
)

// Component describes the agent program: its names, paths, release assets and service file.
type Component struct {
	// Name is the binary and service name, for example dockeruc-agent.
	Name    string
	Version string
	Mode    Mode
	// CanUpdate allows replacing containers. It is only ever set on the machine itself, never by the server.
	CanUpdate bool
	// CanBackup allows copying and replacing the data of containers. It is set the same way.
	CanBackup bool
	// BackupPaths are folders that scripts may add to backups. They are set the same way.
	BackupPaths []string
	// ServerURL is the server this agent is paired with, known once it serves.
	ServerURL string
	// Hostname names the machine when it differs from the process, as in a container. May be nil or return "".
	Hostname func() string
	// TagPrefix selects this component's GitHub releases, for example agent-v.
	TagPrefix string
	// Manifest is the release file with the version and protocol, for example agent-release.json.
	Manifest   string
	StateDir   string
	BinaryPath string
	UnitPath   string
	// Unit is the systemd service file.
	Unit string
	// Arches maps GOARCH to the asset suffix, for example arm to armv7.
	Arches map[string]string
}

// Asset is the release file name of the binary for an architecture.
func (c Component) Asset(goarch string) (string, error) {
	if goarch == "" {
		goarch = runtime.GOARCH
	}
	suffix, ok := c.Arches[goarch]
	if !ok {
		return "", fmt.Errorf("unsupported architecture %s", goarch)
	}
	return c.Name + "-linux-" + suffix, nil
}

func (c Component) userAgent() string { return c.Name + "/" + c.Version }

// VersionLine is what `<name> version` prints. Updates check a downloaded binary against it.
func (c Component) VersionLine(version string) string {
	return fmt.Sprintf("%s %s protocol v%d", c.Name, version, ProtocolVersion)
}
