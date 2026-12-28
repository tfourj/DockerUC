package core

import (
	"context"
	"crypto/ecdh"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// The same values are in tests/session-vector.test.ts, so both sides derive the same keys.
func TestSessionKeysMatchServer(t *testing.T) {
	key := func(b byte) *ecdh.PrivateKey {
		k, err := ecdh.X25519().NewPrivateKey([]byte(strings.Repeat(string(rune(b)), 32)))
		if err != nil {
			t.Fatal(err)
		}
		return k
	}
	server, agent := key(1), key(2)
	shared, err := agent.ECDH(server.PublicKey())
	if err != nil {
		t.Fatal(err)
	}
	raw := func(k *ecdh.PrivateKey) string { return b64.EncodeToString(k.PublicKey().Bytes()) }
	toServer, toAgent, err := sessionKeys(shared, "nonce", raw(server), raw(agent))
	if err != nil {
		t.Fatal(err)
	}
	if got := hex.EncodeToString(toServer.seal([]byte("hello"))); got != "142266eef9db6fd7ec7e9fdf46fe8d92c1f05c8263" {
		t.Errorf("agent to server: %s", got)
	}
	if got := hex.EncodeToString(toAgent.seal([]byte("hello"))); got != "c7dce5ef83e35cabbdb79a42ca3af3d2bf01452807" {
		t.Errorf("server to agent: %s", got)
	}
}

func TestMessagesOpenOnceAndInOrder(t *testing.T) {
	open := func() (*direction, *direction) {
		a, _ := newDirection(make([]byte, 32))
		b, _ := newDirection(make([]byte, 32))
		return a, b
	}
	out, in := open()
	first, second := out.seal([]byte("one")), out.seal([]byte("two"))
	if _, err := in.open(second); err == nil {
		t.Error("reordered message opened")
	}
	out, in = open()
	first = out.seal([]byte("one"))
	if plain, err := in.open(first); err != nil || string(plain) != "one" {
		t.Errorf("got %q %v", plain, err)
	}
	if _, err := in.open(first); err == nil {
		t.Error("repeated message opened")
	}
}

// fakeServer speaks the server side of the protocol for one connection at a time.
func fakeServer(t *testing.T, key ed25519.PrivateKey, serve func(ctx context.Context, conn *secureConn)) string {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ws, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer ws.CloseNow()
		ctx := r.Context()
		eph, _ := ecdh.X25519().GenerateKey(rand.Reader)
		serverEph := b64.EncodeToString(eph.PublicKey().Bytes())
		sig := ed25519.Sign(key, []byte(challengeMessage("n1", serverEph)))
		data, _ := json.Marshal(challengeMsg{Type: "challenge", Protocol: ProtocolVersion, Nonce: "n1", Eph: serverEph,
			Sig: b64.EncodeToString(sig)})
		if ws.Write(ctx, websocket.MessageText, data) != nil {
			return
		}
		_, data, err = ws.Read(ctx)
		if err != nil {
			return
		}
		var hello helloMsg
		_ = json.Unmarshal(data, &hello)
		agentKey, _ := b64.DecodeString(hello.PublicKey)
		agentSig, _ := b64.DecodeString(hello.Sig)
		if !ed25519.Verify(agentKey, []byte(helloMessage("n1", serverEph, hello.Eph)), agentSig) {
			t.Error("hello signature does not verify")
			return
		}
		peerRaw, _ := b64.DecodeString(hello.Eph)
		peer, _ := ecdh.X25519().NewPublicKey(peerRaw)
		shared, _ := eph.ECDH(peer)
		toServer, toAgent, _ := sessionKeys(shared, "n1", serverEph, hello.Eph)
		serve(ctx, &secureConn{ws: ws, out: toAgent, in: toServer})
	}))
	t.Cleanup(srv.Close)
	return srv.URL
}

func installToken(key ed25519.PrivateKey) string {
	return "secret." + b64.EncodeToString(key.Public().(ed25519.PublicKey))
}

func TestEnrollThenRunCommands(t *testing.T) {
	_, key, _ := ed25519.GenerateKey(rand.Reader)
	store := &StateStore{Dir: t.TempDir()}
	acks := make(chan map[string]any, 4)
	url := fakeServer(t, key, func(ctx context.Context, conn *secureConn) {
		var msg map[string]any
		if conn.read(ctx, &msg) != nil {
			return
		}
		if msg["type"] == "enroll" {
			if msg["token"] != "secret" {
				t.Errorf("sent token %v", msg["token"])
			}
			_ = conn.write(ctx, map[string]any{"type": "enrolled", "agentId": "a1", "serverName": "nas"})
			return
		}
		_ = conn.write(ctx, map[string]any{"type": "welcome", "serverName": "nas"})
		for _, command := range []string{"refresh", "shell"} {
			_ = conn.write(ctx, map[string]any{"type": "command", "id": command, "command": command})
		}
		for range 2 {
			ack := map[string]any{}
			if conn.read(ctx, &ack) != nil {
				return
			}
			acks <- ack
		}
		<-ctx.Done()
	})

	st, err := enroll(t.Context(), testComponent, store, url, installToken(key), DefaultReleaseBase)
	if err != nil {
		t.Fatal(err)
	}
	if st.AgentID != "a1" || st.ServerName != "nas" {
		t.Fatalf("got %+v", st)
	}
	a, err := NewAgent(Options{Component: testComponent, Store: store, State: st, Handlers: map[string]Handler{
		"refresh": func(context.Context, json.RawMessage) (Reply, error) { return Reply{}, nil },
	}})
	if err != nil {
		t.Fatal(err)
	}
	ctx, stop := context.WithCancel(t.Context())
	defer stop()
	go a.Run(ctx)
	for range 2 {
		select {
		case ack := <-acks:
			if want := ack["id"] == "refresh"; ack["ok"] != want {
				t.Errorf("got %v", ack)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("no answer")
		}
	}
}

func TestRefusesOtherServer(t *testing.T) {
	_, key, _ := ed25519.GenerateKey(rand.Reader)
	_, other, _ := ed25519.GenerateKey(rand.Reader)
	url := fakeServer(t, other, func(context.Context, *secureConn) { t.Error("sent a hello to another server") })
	store := &StateStore{Dir: t.TempDir()}
	_, err := enroll(t.Context(), testComponent, store, url, installToken(key), DefaultReleaseBase)
	if !errors.Is(err, errServerKey) {
		t.Fatalf("got %v", err)
	}
}

func TestContainerKeepsPairingWhenTokenIsUsed(t *testing.T) {
	_, key, _ := ed25519.GenerateKey(rand.Reader)
	url := fakeServer(t, key, func(ctx context.Context, conn *secureConn) {
		var msg map[string]any
		_ = conn.read(ctx, &msg)
		_ = conn.write(ctx, map[string]any{"type": "rejected", "error": "token already used"})
	})
	t.Setenv("DOCKERUC_SERVER", url)
	t.Setenv("DOCKERUC_TOKEN", installToken(key))
	store := &StateStore{Dir: t.TempDir()}

	same := &PersistedState{TokenHash: tokenHash(installToken(key))}
	if st, err := enrollFromEnv(t.Context(), testComponent, store, same); err != nil || st != same {
		t.Fatalf("paired again: %v", err)
	}
	older := &PersistedState{TokenHash: "other"}
	if st, err := enrollFromEnv(t.Context(), testComponent, store, older); err != nil || st != older {
		t.Fatalf("dropped the pairing: %v", err)
	}
	t.Setenv("DOCKERUC_TOKEN", "")
	if _, err := enrollFromEnv(t.Context(), testComponent, store, nil); err == nil {
		t.Fatal("started without a token")
	}
}

func TestSlowCommandSurvivesReconnect(t *testing.T) {
	_, key, _ := ed25519.GenerateKey(rand.Reader)
	acks := make(chan map[string]any, 1)
	started := make(chan struct{}, 2)
	var sessions atomic.Int32
	url := fakeServer(t, key, func(ctx context.Context, conn *secureConn) {
		var msg map[string]any
		if conn.read(ctx, &msg) != nil {
			return
		}
		if msg["type"] == "enroll" {
			_ = conn.write(ctx, map[string]any{"type": "enrolled", "agentId": "a1", "serverName": "nas"})
			return
		}
		session := sessions.Add(1)
		_ = conn.write(ctx, map[string]any{"type": "welcome", "serverName": "nas"})
		payload := map[string]any{"service": "web"}
		_ = conn.write(ctx, map[string]any{"type": "command", "id": "1", "command": "slow", "payload": payload})
		if session == 1 {
			<-started
			return // the connection is lost while the command runs
		}
		ack := map[string]any{}
		if conn.read(ctx, &ack) == nil {
			acks <- ack
		}
		<-ctx.Done()
	})
	st, err := enroll(t.Context(), testComponent, &StateStore{Dir: t.TempDir()}, url, installToken(key), DefaultReleaseBase)
	if err != nil {
		t.Fatal(err)
	}
	a, err := NewAgent(Options{Component: testComponent, State: st, Slow: map[string]SlowHandler{
		"slow": {Run: func(ctx context.Context, payload json.RawMessage) (Reply, error) {
			started <- struct{}{}
			time.Sleep(200 * time.Millisecond)
			return Reply{Result: map[string]any{"payload": string(payload)}}, ctx.Err()
		}},
	}})
	if err != nil {
		t.Fatal(err)
	}
	go a.Run(t.Context())
	select {
	case ack := <-acks:
		result, _ := ack["result"].(map[string]any)
		if ack["ok"] != true || result["payload"] != `{"service":"web"}` {
			t.Errorf("got %v", ack)
		}
	case <-time.After(8 * time.Second):
		t.Fatal("no answer")
	}
	if len(started) != 0 {
		t.Error("the command ran twice")
	}
}
