package backup

import (
	"bytes"
	"context"
	"crypto/rand"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

type storage struct {
	sync.Mutex
	objects map[string][]byte
	fail    int
	url     string
}

func newStorage(t *testing.T) *storage {
	retryWait = time.Millisecond
	s := &storage{objects: map[string][]byte{}}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		s.Lock()
		defer s.Unlock()
		if s.fail > 0 {
			s.fail--
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte("<Error><Code>AccessDenied</Code></Error>"))
			return
		}
		if r.Method == http.MethodPut {
			s.objects[r.URL.Path] = body
			return
		}
		_, _ = w.Write(s.objects[r.URL.Path])
	}))
	t.Cleanup(srv.Close)
	s.url = srv.URL
	return s
}

func (s *storage) links(_ context.Context, first, count int) (links []string, err error) {
	for i := first; i < first+count; i++ {
		links = append(links, fmt.Sprintf("%s/%d?signature=secret", s.url, i))
	}
	return links, nil
}

func (s *storage) read(t *testing.T, key []byte, count int) ([]byte, error) {
	links, _ := s.links(t.Context(), 0, count)
	r, err := NewReader(t.Context(), key, links)
	if err != nil {
		t.Fatal(err)
	}
	return io.ReadAll(r)
}

func TestRoundTrip(t *testing.T) {
	s := newStorage(t)
	key := make([]byte, 32)
	data := make([]byte, 2*Size+100)
	_, _ = rand.Read(data)
	w, err := NewWriter(t.Context(), key, s.links)
	if err != nil {
		t.Fatal(err)
	}
	s.fail = 2
	if _, err := io.Copy(w, bytes.NewReader(data)); err != nil {
		t.Fatal(err)
	}
	if err := w.Close(); err != nil || w.Chunks != 3 {
		t.Fatalf("%d chunks, %v", w.Chunks, err)
	}
	if bytes.Contains(s.objects["/0"], data[:64]) {
		t.Error("stored unencrypted")
	}
	if got, err := s.read(t, key, 3); err != nil || !bytes.Equal(got, data) {
		t.Errorf("got %d bytes, %v", len(got), err)
	}
	if _, err := s.read(t, key, 2); err == nil {
		t.Error("accepted a backup without its end")
	}
	if _, err := s.read(t, bytes.Repeat([]byte{1}, 32), 3); err == nil {
		t.Error("accepted another key")
	}
	s.objects["/0"], s.objects["/1"] = s.objects["/1"], s.objects["/0"]
	if _, err := s.read(t, key, 3); err == nil {
		t.Error("accepted swapped objects")
	}
}

func TestStreamAfterAnother(t *testing.T) {
	s := newStorage(t)
	w, _ := NewWriter(t.Context(), make([]byte, 32), s.links)
	w.First = 3
	_, _ = w.Write([]byte("list"))
	if err := w.Close(); err != nil || w.Chunks != 1 || len(s.objects["/3"]) == 0 || len(s.objects) != 1 {
		t.Errorf("%d chunks, %d objects, %v", w.Chunks, len(s.objects), err)
	}
}

func TestErrorsHideTheLink(t *testing.T) {
	s := newStorage(t)
	s.fail = 100
	w, _ := NewWriter(t.Context(), make([]byte, 32), s.links)
	err := w.Close()
	if err == nil || strings.Contains(err.Error(), "secret") || !strings.Contains(err.Error(), "AccessDenied") {
		t.Errorf("got %v", err)
	}
	s.url = "http://127.0.0.1:1"
	if err := w.Close(); err == nil || strings.Contains(err.Error(), "secret") {
		t.Errorf("got %v", err)
	}
}
