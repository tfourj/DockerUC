package core

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// rejectedError is the server's reason for refusing to pair, for example an expired token.
type rejectedError struct{ reason string }

func (e rejectedError) Error() string { return "pairing rejected: " + e.reason }

// splitToken separates an install token into the one-time secret and the server's public key.
func splitToken(token string) (secret, serverKey string, err error) {
	secret, serverKey, ok := strings.Cut(strings.TrimSpace(token), ".")
	if !ok || secret == "" {
		return "", "", errors.New("the token is incomplete, copy it again from the DockerUC UI")
	}
	if _, err := parseServerKey(serverKey); err != nil {
		return "", "", errors.New("the token is incomplete, copy it again from the DockerUC UI")
	}
	return secret, serverKey, nil
}

func tokenHash(token string) string {
	sum := sha256.Sum256([]byte(strings.TrimSpace(token)))
	return hex.EncodeToString(sum[:])
}

// pendingSeed keeps the new key until pairing is done, so a retry with the same token is accepted.
func pendingSeed(dir string) ([]byte, string, error) {
	path := filepath.Join(dir, "pending-key")
	if data, err := os.ReadFile(path); err == nil && len(data) == ed25519.SeedSize {
		return data, path, nil
	}
	seed := make([]byte, ed25519.SeedSize)
	if _, err := rand.Read(seed); err != nil {
		return nil, "", err
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, "", err
	}
	return seed, path, os.WriteFile(path, seed, 0o600)
}

// enroll pairs this machine with a one-time token and saves the result.
func enroll(ctx context.Context, c Component, store *StateStore,
	server, token, releaseBase string) (*PersistedState, error) {
	serverURL, err := validateServerURL(server)
	if err != nil {
		return nil, err
	}
	base, err := validateReleaseBase(releaseBase)
	if err != nil {
		return nil, err
	}
	secret, serverPublic, err := splitToken(token)
	if err != nil {
		return nil, err
	}
	serverKey, err := parseServerKey(serverPublic)
	if err != nil {
		return nil, err
	}
	seed, pending, err := pendingSeed(store.Dir)
	if err != nil {
		return nil, err
	}

	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	conn, err := dial(ctx, serverURL, ed25519.NewKeyFromSeed(seed), serverKey, c.userAgent())
	if err != nil {
		return nil, fmt.Errorf("could not connect to DockerUC at %s: %w", serverURL, err)
	}
	defer conn.ws.CloseNow()
	if err := conn.write(ctx, enrollMsg{Type: "enroll", Token: secret, Info: CurrentInfo(c)}); err != nil {
		return nil, err
	}
	var answer serverMessage
	if err := conn.read(ctx, &answer); err != nil {
		return nil, err
	}
	if answer.Type != "enrolled" {
		return nil, rejectedError{answer.Error}
	}
	st := &PersistedState{
		ServerURL:       serverURL,
		AgentID:         answer.AgentID,
		PrivateKey:      b64.EncodeToString(seed),
		ServerPublicKey: serverPublic,
		ReleaseBase:     base,
		ServerName:      answer.ServerName,
		TokenHash:       tokenHash(token),
		EnrolledAt:      time.Now().UnixMilli(),
	}
	if err := store.Save(st); err != nil {
		return nil, err
	}
	_ = os.Remove(pending)
	return st, nil
}

// enrollFromEnv pairs a container with the server and token in its environment. It keeps trying, because the
// container would otherwise restart in a loop. A new token replaces an earlier pairing.
func enrollFromEnv(ctx context.Context, c Component, store *StateStore, st *PersistedState) (*PersistedState, error) {
	server, token := os.Getenv("DOCKERUC_SERVER"), os.Getenv("DOCKERUC_TOKEN")
	if token == "" || (st != nil && st.TokenHash == tokenHash(token)) {
		if st == nil {
			return nil, errors.New("set DOCKERUC_SERVER and DOCKERUC_TOKEN to pair this agent")
		}
		return st, nil
	}
	errorsLog := newRepeatLog(time.Hour)
	for wait := 2 * time.Second; ; wait = min(wait*2, time.Minute) {
		paired, err := enroll(ctx, c, store, server, token, DefaultReleaseBase)
		if err == nil {
			return paired, nil
		}
		errorsLog.Print(err.Error())
		var rejected rejectedError
		if errors.As(err, &rejected) {
			if st != nil {
				return st, nil
			}
			errorsLog.Print("create a new token in the DockerUC UI and start the agent with it")
			wait = rejectedRetry
		}
		if !sleep(ctx, wait) {
			return nil, ctx.Err()
		}
	}
}
