package core

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/ed25519"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/coder/websocket"
)

const sessionInfo = "dockeruc-session-v1"

var b64 = base64.RawURLEncoding

// direction encrypts or decrypts the messages going one way. The nonce is the message number, which is never
// sent, so a dropped, repeated or reordered message fails to open.
type direction struct {
	aead  cipher.AEAD
	count uint64
}

func newDirection(key []byte) (*direction, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	return &direction{aead: aead}, nil
}

func (d *direction) nonce() []byte {
	out := make([]byte, 12)
	binary.BigEndian.PutUint64(out[4:], d.count)
	d.count++
	return out
}

func (d *direction) seal(plaintext []byte) []byte { return d.aead.Seal(nil, d.nonce(), plaintext, nil) }

func (d *direction) open(data []byte) ([]byte, error) { return d.aead.Open(nil, d.nonce(), data, nil) }

// sessionKeys derives the keys of one connection. Keep in sync with src/server/crypto/session.ts.
func sessionKeys(shared []byte, nonce, serverEph, agentEph string) (toServer, toAgent *direction, err error) {
	salt := sha256.Sum256([]byte(nonce + "\n" + serverEph + "\n" + agentEph))
	keys, err := hkdf.Key(sha256.New, shared, salt[:], sessionInfo, 64)
	if err != nil {
		return nil, nil, err
	}
	if toServer, err = newDirection(keys[:32]); err != nil {
		return nil, nil, err
	}
	toAgent, err = newDirection(keys[32:])
	return toServer, toAgent, err
}

// secureConn is a connection whose server proved its key. All messages on it are encrypted.
type secureConn struct {
	ws      *websocket.Conn
	writeMu sync.Mutex
	out     *direction
	in      *direction
}

// dial connects to the server, checks that it holds serverKey and proves this agent's own key.
func dial(ctx context.Context, serverURL string, key ed25519.PrivateKey, serverKey ed25519.PublicKey,
	userAgent string) (*secureConn, error) {
	wsURL, err := websocketURL(serverURL)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	ws, _, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{
		HTTPHeader: map[string][]string{"User-Agent": {userAgent}},
	})
	if err != nil {
		return nil, err
	}
	ws.SetReadLimit(256 * 1024)
	conn, err := handshake(ctx, ws, key, serverKey)
	if err != nil {
		ws.CloseNow()
		return nil, err
	}
	return conn, nil
}

func handshake(ctx context.Context, ws *websocket.Conn, key ed25519.PrivateKey,
	serverKey ed25519.PublicKey) (*secureConn, error) {
	_, data, err := ws.Read(ctx)
	if err != nil {
		return nil, err
	}
	var challenge challengeMsg
	if err := json.Unmarshal(data, &challenge); err != nil || challenge.Type != "challenge" || challenge.Nonce == "" {
		return nil, errors.New("server did not send a challenge")
	}
	sig, err := b64.DecodeString(challenge.Sig)
	if err != nil || !ed25519.Verify(serverKey, []byte(challengeMessage(challenge.Nonce, challenge.Eph)), sig) {
		return nil, errServerKey
	}
	if challenge.Protocol != ProtocolVersion {
		return nil, fmt.Errorf("server uses agent protocol %d, this agent %d", challenge.Protocol, ProtocolVersion)
	}
	peerRaw, err := b64.DecodeString(challenge.Eph)
	if err != nil {
		return nil, errors.New("server sent an invalid session key")
	}
	peer, err := ecdh.X25519().NewPublicKey(peerRaw)
	if err != nil {
		return nil, errors.New("server sent an invalid session key")
	}
	eph, err := ecdh.X25519().GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	shared, err := eph.ECDH(peer)
	if err != nil {
		return nil, err
	}
	agentEph := b64.EncodeToString(eph.PublicKey().Bytes())
	out, in, err := sessionKeys(shared, challenge.Nonce, challenge.Eph, agentEph)
	if err != nil {
		return nil, err
	}
	hello, err := json.Marshal(helloMsg{
		Type:      "hello",
		PublicKey: b64.EncodeToString(key.Public().(ed25519.PublicKey)),
		Eph:       agentEph,
		Sig:       b64.EncodeToString(ed25519.Sign(key, []byte(helloMessage(challenge.Nonce, challenge.Eph, agentEph)))),
	})
	if err != nil {
		return nil, err
	}
	if err := ws.Write(ctx, websocket.MessageText, hello); err != nil {
		return nil, err
	}
	return &secureConn{ws: ws, out: out, in: in}, nil
}

func (c *secureConn) read(ctx context.Context, target any) error {
	kind, data, err := c.ws.Read(ctx)
	if err != nil {
		return err
	}
	if kind != websocket.MessageBinary {
		return errors.New("server sent a message that is not encrypted")
	}
	plain, err := c.in.open(data)
	if err != nil {
		return errors.New("could not decrypt a message from the server")
	}
	return json.Unmarshal(plain, target)
}

func (c *secureConn) write(ctx context.Context, value any) error {
	data, err := json.Marshal(value)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	// Messages must be sent in the order they were encrypted.
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	return c.ws.Write(ctx, websocket.MessageBinary, c.out.seal(data))
}
