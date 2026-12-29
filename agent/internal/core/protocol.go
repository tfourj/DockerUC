package core

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"runtime"
	"strings"
)

// ProtocolVersion is wire protocol v1. Keep in sync with src/server/agents/protocol.ts.
const ProtocolVersion = 1

// errServerKey means whoever answered is not the server this agent was paired with.
var errServerKey = errors.New("server key does not match the install token, refusing to connect")

func challengeMessage(nonce, eph string) string {
	return "dockeruc-challenge:v1\n" + nonce + "\n" + eph
}

func helloMessage(nonce, serverEph, agentEph string) string {
	return "dockeruc-hello:v1\n" + nonce + "\n" + serverEph + "\n" + agentEph
}

type challengeMsg struct {
	Type     string `json:"type"`
	Protocol int    `json:"protocol"`
	Nonce    string `json:"nonce"`
	Eph      string `json:"eph"`
	Sig      string `json:"sig"`
}

type helloMsg struct {
	Type      string `json:"type"`
	PublicKey string `json:"publicKey"`
	Eph       string `json:"eph"`
	Sig       string `json:"sig"`
}

// serverMessage is any encrypted message from the server.
type serverMessage struct {
	Type       string `json:"type"`
	ID         string `json:"id"`
	Command    string `json:"command"`
	AgentID    string `json:"agentId"`
	ServerName string `json:"serverName"`
	Error      string `json:"error"`
	// Payload holds the details of a command, for example which service to update, or the answer to a call.
	Payload json.RawMessage `json:"payload"`
}

// AgentInfo is sent when pairing and with every status message.
type AgentInfo struct {
	Version  string `json:"version"`
	Protocol int    `json:"protocol"`
	OS       string `json:"os"`
	Arch     string `json:"arch"`
	Hostname string `json:"hostname"`
	Mode     Mode   `json:"mode"`
	// CanUpdate tells the server that the owner of this machine allowed container updates.
	CanUpdate bool `json:"canUpdate"`
	// CanControl means this agent can start and stop containers, which comes with CanUpdate.
	CanControl bool `json:"canControl"`
	// CanBackup tells the server that the owner allowed to copy and replace the data of containers.
	CanBackup bool `json:"canBackup"`
	// BackupPaths are the folders the owner allowed scripts to add to backups. It is never null, which tells the server
	// that this agent can select files.
	BackupPaths []string `json:"backupPaths"`
}

// CurrentInfo describes this agent and its machine.
func CurrentInfo(c Component) AgentInfo {
	hostname := ""
	if c.Hostname != nil {
		hostname = c.Hostname()
	}
	if hostname == "" {
		hostname, _ = os.Hostname()
	}
	return AgentInfo{
		Version:     c.Version,
		Protocol:    ProtocolVersion,
		OS:          runtime.GOOS,
		Arch:        runtime.GOARCH,
		Hostname:    hostname,
		Mode:        c.Mode,
		CanUpdate:   c.CanUpdate,
		CanControl:  c.CanUpdate,
		CanBackup:   c.CanBackup,
		BackupPaths: append([]string{}, c.BackupPaths...),
	}
}

type enrollMsg struct {
	Type  string    `json:"type"`
	Token string    `json:"token"`
	Info  AgentInfo `json:"info"`
}

type statusMsg struct {
	Type string    `json:"type"`
	Info AgentInfo `json:"info"`
}

type ackMsg struct {
	Type   string         `json:"type"`
	ID     string         `json:"id"`
	OK     bool           `json:"ok"`
	Error  string         `json:"error,omitempty"`
	Result map[string]any `json:"result,omitempty"`
}

func validateServerURL(value string) (string, error) {
	trimmed := strings.TrimRight(strings.TrimSpace(value), "/")
	u, err := url.Parse(trimmed)
	if err != nil || u.Host == "" || u.User != nil || u.RawQuery != "" || (u.Scheme != "https" && u.Scheme != "http") {
		return "", errors.New("server must be a URL like https://dockeruc.example.com")
	}
	return trimmed, nil
}

func websocketURL(serverURL string) (string, error) {
	u, err := url.Parse(serverURL)
	if err != nil {
		return "", err
	}
	switch u.Scheme {
	case "https":
		u.Scheme = "wss"
	case "http":
		u.Scheme = "ws"
	default:
		return "", fmt.Errorf("unsupported server URL scheme %q", u.Scheme)
	}
	u.Path = strings.TrimRight(u.Path, "/") + "/api/agents/ws"
	return u.String(), nil
}
