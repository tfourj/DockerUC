package core

import (
	"context"
	"crypto/ed25519"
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
type Handler func(ctx context.Context) (Reply, error)

// Options configure an Agent.
type Options struct {
	Component Component
	Store     *StateStore
	State     *PersistedState
	// Handlers for the component's own commands. ping, update and unpair are built in.
	Handlers map[string]Handler
	// Update installs a newer release. Defaults to the GitHub release lookup.
	Update func() (UpdateOutcome, error)
	// Exit ends the process. Defaults to os.Exit.
	Exit func(code int)
	// Loop runs while a session is connected, for example periodic reports. Send writes one message.
	Loop func(ctx context.Context, send func(any) error)
}

// Agent keeps the connection to the server and runs its commands.
type Agent struct {
	opts      Options
	key       ed25519.PrivateKey
	server    ed25519.PublicKey
	commandMu sync.Mutex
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
	return &Agent{opts: opts, key: key, server: server}, nil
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
	go a.statusLoop(ctx, conn)
	for {
		var msg serverMessage
		if err := conn.read(ctx, &msg); err != nil {
			return err
		}
		switch msg.Type {
		case "welcome":
			log.Printf("connected to %s as %q", a.opts.State.ServerURL, msg.ServerName)
			if a.opts.Loop != nil {
				go a.opts.Loop(ctx, func(v any) error { return conn.write(ctx, v) })
			}
		case "command":
			go a.handleCommand(ctx, conn, msg.ID, msg.Command)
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

func (a *Agent) handler(command string) (Handler, bool) {
	switch command {
	case "ping":
		return func(context.Context) (Reply, error) { return Reply{}, nil }, true
	case "update":
		return a.update, true
	case "unpair":
		return a.unpair, true
	}
	handler, ok := a.opts.Handlers[command]
	return handler, ok
}

func (a *Agent) handleCommand(ctx context.Context, conn *secureConn, id, command string) {
	a.commandMu.Lock()
	defer a.commandMu.Unlock()
	var reply Reply
	err := fmt.Errorf("unsupported command %q", command)
	if handler, ok := a.handler(command); ok {
		reply, err = handler(ctx)
	}
	msg := ackMsg{Type: "ack", ID: id, OK: err == nil, Result: reply.Result}
	if err != nil {
		msg.Error = err.Error()
		if len(msg.Error) > 900 {
			msg.Error = msg.Error[:900]
		}
	}
	if writeErr := conn.write(ctx, msg); writeErr != nil {
		log.Printf("could not acknowledge %s: %v", command, writeErr)
	}
	if err == nil && reply.After != nil {
		reply.After()
	}
}

func (a *Agent) update(context.Context) (Reply, error) {
	if a.opts.Component.Mode == ModeDocker {
		return Reply{}, errors.New("pull the new agent image to update this agent")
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

func (a *Agent) unpair(context.Context) (Reply, error) {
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
