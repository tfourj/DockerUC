package core

import (
	"cmp"
	"context"
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math/rand/v2"
	"os"
	"sync"
	"time"

	"github.com/coder/websocket"
)

const (
	statusInterval = 30 * time.Second
	// rejectedRetry is how long to wait after the server refused this agent.
	rejectedRetry = 5 * time.Minute
)

// Reply is a handler's answer. After runs once the acknowledgement was sent, for example a restart.
type Reply struct {
	Result map[string]any
	After  func()
}

// Handler runs one command type. Handlers are fixed operations: the server never supplies a command, path or URL.
type Handler func(ctx context.Context, payload json.RawMessage) (Reply, error)

// SlowHandler is a handler with its own time limit, slowTime when it is zero.
type SlowHandler struct {
	Run   Handler
	Limit time.Duration
}

// Options configure an Agent.
type Options struct {
	Component Component
	Store     *StateStore
	State     *PersistedState
	// Handlers for the component's own commands. ping, update and unpair are built in.
	Handlers map[string]Handler
	// Slow handlers can take minutes. They run one at a time and finish even when the connection is lost.
	Slow map[string]SlowHandler
	// Caller lets slow handlers ask the server something.
	Caller *Caller
	// Connected runs once, before any slow command, when the server accepted this agent for the first time.
	Connected func(ctx context.Context)
	// Update installs a newer release. Defaults to the GitHub release lookup.
	Update func() (UpdateOutcome, error)
	// Exit ends the process. Defaults to os.Exit.
	Exit func(code int)
	// Loop runs while a session is connected, for example periodic reports. Send writes one message.
	Loop func(ctx context.Context, send func(any) error)
}

// Agent keeps the connection to the server and runs its commands.
type Agent struct {
	opts   Options
	key    ed25519.PrivateKey
	server ed25519.PublicKey
	// busy is held by everything that must not overlap: container updates, updates of the agent and unpairing.
	busy      sync.Mutex
	connected sync.Once
	// done keeps the answers of slow commands, which the server sends again when the connection was lost.
	done map[string]ackMsg
}

// NewAgent checks the stored keys and prepares an agent.
func NewAgent(opts Options) (*Agent, error) {
	key, err := opts.State.privateKey()
	if err != nil {
		return nil, err
	}
	server, err := parseServerKey(opts.State.ServerPublicKey)
	if err != nil {
		return nil, err
	}
	if opts.Exit == nil {
		opts.Exit = os.Exit
	}
	if opts.Caller == nil {
		opts.Caller = NewCaller()
	}
	return &Agent{opts: opts, key: key, server: server, done: map[string]ackMsg{}}, nil
}

// Run keeps a connection open, reconnecting with jittered backoff.
func (a *Agent) Run(ctx context.Context) {
	backoff := time.Second
	errorsLog := newRepeatLog(time.Hour)
	for ctx.Err() == nil {
		started := time.Now()
		err := a.session(ctx)
		if ctx.Err() != nil {
			return
		}
		wait := backoff
		var closeErr websocket.CloseError
		if errors.As(err, &closeErr) && (closeErr.Code == 4404 || closeErr.Code == 4401) {
			errorsLog.Print(fmt.Sprintf("server rejected this agent (%s). Pair it again from the DockerUC UI.", closeErr.Reason))
			wait = rejectedRetry
		} else {
			errorsLog.Print(fmt.Sprintf("connection lost: %v", err))
		}
		if time.Since(started) > time.Minute {
			// The session was up for a while, so this is a new problem worth logging.
			backoff = time.Second
			errorsLog.Reset()
		} else if backoff < time.Minute {
			backoff *= 2
		}
		if !sleep(ctx, wait+time.Duration(rand.Int64N(int64(time.Second)))) {
			return
		}
	}
}

// sleep waits and returns false when ctx ended first.
func sleep(ctx context.Context, d time.Duration) bool {
	select {
	case <-ctx.Done():
		return false
	case <-time.After(d):
		return true
	}
}

func (a *Agent) session(ctx context.Context) error {
	conn, err := dial(ctx, a.opts.State.ServerURL, a.key, a.server, a.opts.Component.userAgent())
	if err != nil {
		return err
	}
	defer conn.ws.CloseNow()
	if err := conn.write(ctx, statusMsg{Type: "status", Info: CurrentInfo(a.opts.Component)}); err != nil {
		return err
	}

	ctx, stop := context.WithCancel(ctx)
	defer stop()
	defer a.opts.Caller.attach(nil)
	go a.statusLoop(ctx, conn)
	for {
		var msg serverMessage
		if err := conn.read(ctx, &msg); err != nil {
			return err
		}
		switch msg.Type {
		case "welcome":
			log.Printf("connected to %s as %q", a.opts.State.ServerURL, msg.ServerName)
			a.opts.Caller.attach(func(v any) error { return conn.write(ctx, v) })
			a.connected.Do(func() { a.onConnected(ctx) })
			if a.opts.Loop != nil {
				go a.opts.Loop(ctx, func(v any) error { return conn.write(ctx, v) })
			}
		case "reply":
			a.opts.Caller.receive(msg)
		case "command":
			go a.handleCommand(ctx, conn, msg)
		}
	}
}

// statusLoop keeps the connection alive and closes it when the server stopped answering.
func (a *Agent) statusLoop(ctx context.Context, conn *secureConn) {
	for sleep(ctx, statusInterval) {
		pingCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
		err := conn.ws.Ping(pingCtx)
		cancel()
		if err == nil {
			err = conn.write(ctx, statusMsg{Type: "status", Info: CurrentInfo(a.opts.Component)})
		}
		if err != nil {
			conn.ws.CloseNow()
			return
		}
	}
}

// slowTime limits a slow command, which could otherwise block all later ones.
const slowTime = 20 * time.Minute

func (a *Agent) onConnected(ctx context.Context) {
	if a.opts.Connected == nil {
		return
	}
	// Taken here, so that no command which arrives next is faster.
	a.busy.Lock()
	go func() {
		defer a.busy.Unlock()
		ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), slowTime)
		defer cancel()
		a.opts.Connected(ctx)
	}()
}

func (a *Agent) handleCommand(ctx context.Context, conn *secureConn, msg serverMessage) {
	var reply Reply
	var ack ackMsg
	handler, quick := a.opts.Handlers[msg.Command]
	slow, isSlow := a.opts.Slow[msg.Command]
	switch {
	case msg.Command == "ping":
		ack = newAck(msg.ID, reply, nil)
	case msg.Command == "update" || msg.Command == "unpair":
		a.busy.Lock()
		defer a.busy.Unlock()
		handler = a.unpair
		if msg.Command == "update" {
			handler = a.update
		}
		reply, ack = run(ctx, handler, msg)
	case isSlow:
		a.busy.Lock()
		defer a.busy.Unlock()
		known, ok := a.done[msg.ID]
		if !ok {
			slowCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), cmp.Or(slow.Limit, slowTime))
			defer cancel()
			reply, known = run(slowCtx, slow.Run, msg)
			if len(a.done) >= 100 {
				clear(a.done)
			}
			a.done[msg.ID] = known
		}
		ack = known
	case quick:
		reply, ack = run(ctx, handler, msg)
	default:
		ack = newAck(msg.ID, reply, fmt.Errorf("unsupported command %q", msg.Command))
	}
	if err := conn.write(ctx, ack); err != nil {
		log.Printf("could not acknowledge %s: %v", msg.Command, err)
	}
	if ack.OK && reply.After != nil {
		reply.After()
	}
}

func run(ctx context.Context, handler Handler, msg serverMessage) (Reply, ackMsg) {
	reply, err := handler(ctx, msg.Payload)
	return reply, newAck(msg.ID, reply, err)
}

func newAck(id string, reply Reply, err error) ackMsg {
	ack := ackMsg{Type: "ack", ID: id, OK: err == nil, Result: reply.Result}
	if err != nil {
		ack.Error = err.Error()
		if len(ack.Error) > 900 {
			ack.Error = ack.Error[:900]
		}
	}
	return ack
}

func (a *Agent) update(context.Context, json.RawMessage) (Reply, error) {
	if a.opts.Component.Mode == ModeDocker {
		return Reply{}, errors.New("this agent is updated with its image")
	}
	log.Print("update requested")
	update := a.opts.Update
	if update == nil {
		update = func() (UpdateOutcome, error) {
			return Update(a.opts.Component, a.opts.State.ReleaseBase, a.opts.Component.BinaryPath)
		}
	}
	outcome, err := update()
	if err != nil {
		return Reply{}, err
	}
	reply := Reply{Result: map[string]any{"updated": outcome.Updated, "latestVersion": outcome.LatestVersion}}
	if outcome.Updated {
		reply.After = func() {
			log.Printf("updated to %s, restarting", outcome.LatestVersion)
			time.Sleep(time.Second)
			// Non-zero exit makes systemd (Restart=on-failure) start the new binary.
			a.opts.Exit(75)
		}
	}
	return reply, nil
}

func (a *Agent) unpair(context.Context, json.RawMessage) (Reply, error) {
	log.Print("unpaired by server, removing local pairing state")
	return Reply{After: func() {
		time.Sleep(500 * time.Millisecond)
		if err := a.opts.Store.Remove(); err != nil {
			log.Printf("could not remove state: %v", err)
		}
		// Exit cleanly so systemd leaves the service stopped until it is paired again.
		a.opts.Exit(0)
	}}, nil
}
