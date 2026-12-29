package core

import (
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
)

// DefaultReleaseBase is the releases page agents update from. Agent releases have their own tag prefix there.
const DefaultReleaseBase = "https://github.com/tfourj/DockerUC/releases"

// PersistedState is everything the agent needs to reconnect. It is stored root-only (0600).
type PersistedState struct {
	ServerURL       string `json:"server_url"`
	AgentID         string `json:"agent_id"`
	PrivateKey      string `json:"private_key"`       // base64url Ed25519 seed
	ServerPublicKey string `json:"server_public_key"` // base64url raw Ed25519 key
	ReleaseBase     string `json:"release_base"`
	ServerName      string `json:"server_name,omitempty"`
	// TokenHash tells a container whether the token in its environment was used already.
	TokenHash  string `json:"token_hash,omitempty"`
	EnrolledAt int64  `json:"enrolled_at"`
	// AllowUpdates lets this agent replace containers with newer builds.
	AllowUpdates bool `json:"allow_updates,omitempty"`
	// AllowBackups lets this agent copy and restore the data of containers.
	AllowBackups bool `json:"allow_backups,omitempty"`
	// BackupPaths are folders that scripts may add to backups.
	BackupPaths []string `json:"backup_paths,omitempty"`
}

func (s *PersistedState) privateKey() (ed25519.PrivateKey, error) {
	seed, err := b64.DecodeString(s.PrivateKey)
	if err != nil || len(seed) != ed25519.SeedSize {
		return nil, errors.New("stored private key is invalid")
	}
	return ed25519.NewKeyFromSeed(seed), nil
}

func parseServerKey(value string) (ed25519.PublicKey, error) {
	raw, err := b64.DecodeString(value)
	if err != nil || len(raw) != ed25519.PublicKeySize {
		return nil, errors.New("server public key is invalid")
	}
	return ed25519.PublicKey(raw), nil
}

// StateStore keeps the pairing state in Dir.
type StateStore struct {
	Dir string
}

// ErrNotPaired means there is no state file yet.
var ErrNotPaired = errors.New("agent is not paired")

func (s *StateStore) path() string { return filepath.Join(s.Dir, "state.json") }

func (s *StateStore) Load() (*PersistedState, error) {
	data, err := os.ReadFile(s.path())
	if errors.Is(err, os.ErrNotExist) {
		return nil, ErrNotPaired
	}
	if err != nil {
		return nil, err
	}
	var state PersistedState
	if err := json.Unmarshal(data, &state); err != nil {
		return nil, err
	}
	return &state, nil
}

func (s *StateStore) Save(state *PersistedState) error {
	if err := os.MkdirAll(s.Dir, 0o700); err != nil {
		return err
	}
	if err := os.Chmod(s.Dir, 0o700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(state, "", "  ")
	if err != nil {
		return err
	}
	tmp := s.path() + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, s.path())
}

func (s *StateStore) Remove() error {
	err := os.Remove(s.path())
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}
