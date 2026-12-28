package core

import (
	"encoding/json"
	"testing"
	"testing/synctest"
	"time"
)

func TestCallSurvivesALostConnection(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		c := NewCaller()
		result := make(chan error, 1)
		var got struct{ Value int }
		go func() { result <- c.Call(t.Context(), "links", nil, &got) }()
		synctest.Wait()

		// The first connection takes the request and breaks before the answer.
		c.attach(func(any) error { return nil })
		synctest.Wait()
		c.attach(nil)
		synctest.Wait()
		c.attach(func(v any) error {
			go c.receive(serverMessage{ID: v.(callMsg).ID, Payload: json.RawMessage(`{"value":7}`)})
			return nil
		})
		if err := <-result; err != nil || got.Value != 7 {
			t.Fatalf("got %d, %v", got.Value, err)
		}
	})
}

func TestCallErrors(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		c := NewCaller()
		started := time.Now()
		if err := c.Call(t.Context(), "links", nil, nil); err == nil || time.Since(started) != callTime {
			t.Errorf("got %v after %s", err, time.Since(started))
		}
		c.attach(func(v any) error {
			go c.receive(serverMessage{ID: v.(callMsg).ID, Error: "not found"})
			return nil
		})
		if err := c.Call(t.Context(), "links", nil, nil); err == nil || err.Error() != "not found" {
			t.Errorf("got %v", err)
		}
		if len(c.waiting) != 0 {
			t.Error("calls are left over")
		}
	})
}
