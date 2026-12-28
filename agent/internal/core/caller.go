package core

import (
	"context"
	"encoding/json"
	"errors"
	"strconv"
	"sync"
	"time"
)

const (
	// replyTime is how long the server has to answer before a call is repeated.
	replyTime = 30 * time.Second
	// callTime limits a call as a whole, for example while the connection is lost.
	callTime = 5 * time.Minute
)

// Caller asks the server something in the middle of a slow command, and waits for the connection when it is lost.
type Caller struct {
	mu      sync.Mutex
	send    func(any) error
	changed chan struct{}
	waiting map[string]chan serverMessage
	count   int
}

func NewCaller() *Caller {
	return &Caller{changed: make(chan struct{}), waiting: map[string]chan serverMessage{}}
}

// attach sets how messages are sent, nil when the connection was lost.
func (c *Caller) attach(send func(any) error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.send = send
	close(c.changed)
	c.changed = make(chan struct{})
}

func (c *Caller) receive(msg serverMessage) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if waiting, ok := c.waiting[msg.ID]; ok {
		delete(c.waiting, msg.ID)
		waiting <- msg
	}
}

type callMsg struct {
	Type   string `json:"type"`
	ID     string `json:"id"`
	Method string `json:"method"`
	Params any    `json:"params"`
}

// Call sends one request and decodes the answer into result. Requests can arrive twice, so they must be repeatable.
func (c *Caller) Call(ctx context.Context, method string, params, result any) error {
	ctx, cancel := context.WithTimeoutCause(ctx, callTime, errors.New("DockerUC did not answer"))
	defer cancel()
	for {
		answer := make(chan serverMessage, 1)
		c.mu.Lock()
		c.count++
		id := strconv.Itoa(c.count)
		send, changed := c.send, c.changed
		c.waiting[id] = answer
		c.mu.Unlock()

		var timeout <-chan time.Time
		if send != nil && send(callMsg{Type: "call", ID: id, Method: method, Params: params}) == nil {
			timeout = time.After(replyTime)
		}
		select {
		case msg := <-answer:
			if msg.Error != "" {
				return errors.New(msg.Error)
			}
			return json.Unmarshal(msg.Payload, result)
		case <-changed:
		case <-timeout:
		case <-ctx.Done():
		}
		c.mu.Lock()
		delete(c.waiting, id)
		c.mu.Unlock()
		if ctx.Err() != nil {
			return context.Cause(ctx)
		}
	}
}
