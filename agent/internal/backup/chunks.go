// Package backup encrypts a stream and stores it as numbered objects behind links that DockerUC signs. The agent never
// has the credentials of the storage.
package backup

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/binary"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"time"
)

// Size is how much of the stream one object holds.
const Size = 16 << 20

// linkBatch is how many links are requested at once. Each request also tells the server how far the backup is.
const linkBatch = 5

var retryWait = 2 * time.Second

const attempts = 5

// Links returns signed links for the objects from first on.
type Links func(ctx context.Context, first, count int) ([]string, error)

var client = &http.Client{
	Timeout: 15 * time.Minute,
	// A signed link belongs to one address.
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
}

func newAEAD(key []byte) (cipher.AEAD, error) {
	if len(key) != 32 {
		return nil, errors.New("the backup key is invalid")
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}

// position ties an object to its place, so none can be swapped, repeated or cut off at the end.
func position(index int, last bool) []byte {
	out := binary.BigEndian.AppendUint64(nil, uint64(index))
	if last {
		return append(out, 1)
	}
	return append(out, 0)
}

// refused is an answer that another try with the same link would not change.
type refused struct{ error }

// transfer sends one request and returns the body. Errors never contain the link, which works like a password.
func transfer(ctx context.Context, method, link string, body []byte) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, method, link, bytes.NewReader(body))
	if err != nil {
		return nil, errors.New("the server sent an invalid storage link")
	}
	resp, err := client.Do(req)
	if err != nil {
		var urlErr *url.Error
		if errors.As(err, &urlErr) {
			err = urlErr.Err
		}
		return nil, fmt.Errorf("could not reach the storage at %s: %w", req.URL.Host, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode > 299 {
		var answer struct{ Code string }
		_ = xml.NewDecoder(io.LimitReader(resp.Body, 8192)).Decode(&answer)
		return nil, refused{fmt.Errorf("the storage returned HTTP %d %s", resp.StatusCode, answer.Code)}
	}
	return io.ReadAll(io.LimitReader(resp.Body, Size+1024))
}

// retry repeats a transfer with a growing wait. fresh returns a new link after the storage refused the last one.
func retry(ctx context.Context, link string, fresh func() (string, error), try func(string) error) error {
	wait := retryWait
	for i := 1; ; i++ {
		err := try(link)
		if err == nil || i == attempts || ctx.Err() != nil {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(wait):
		}
		wait *= 2
		var no refused
		if errors.As(err, &no) {
			if link, err = fresh(); err != nil {
				return err
			}
		}
	}
}

func one(ctx context.Context, links Links, index int) (string, error) {
	got, err := links(ctx, index, 1)
	if err != nil {
		return "", err
	}
	if len(got) != 1 {
		return "", errors.New("the server sent no storage link")
	}
	return got[0], nil
}

// Writer uploads what is written to it. Close has to succeed for the backup to be complete.
type Writer struct {
	ctx   context.Context
	links Links
	aead  cipher.AEAD
	ready []string
	buf   []byte
	// First is the number of the first object, for a stream that is stored after another one.
	First int
	// Chunks and Bytes are what was uploaded so far.
	Chunks int
	Bytes  int64
}

func NewWriter(ctx context.Context, key []byte, links Links) (*Writer, error) {
	aead, err := newAEAD(key)
	if err != nil {
		return nil, err
	}
	return &Writer{ctx: ctx, links: links, aead: aead, buf: make([]byte, 0, Size)}, nil
}

func (w *Writer) Write(data []byte) (int, error) {
	total := len(data)
	for len(data) > 0 {
		if len(w.buf) == Size {
			if err := w.flush(false); err != nil {
				return 0, err
			}
		}
		n := min(Size-len(w.buf), len(data))
		w.buf = append(w.buf, data[:n]...)
		data = data[n:]
	}
	return total, nil
}

func (w *Writer) Close() error { return w.flush(true) }

func (w *Writer) flush(last bool) error {
	index := w.First + w.Chunks
	if len(w.ready) == 0 {
		links, err := w.links(w.ctx, index, linkBatch)
		if err != nil {
			return err
		}
		if len(links) == 0 {
			return errors.New("the server sent no storage link")
		}
		w.ready = links
	}
	nonce := make([]byte, w.aead.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return err
	}
	body := w.aead.Seal(nonce, nonce, w.buf, position(index, last))
	link := w.ready[0]
	w.ready = w.ready[1:]
	fresh := func() (string, error) { return one(w.ctx, w.links, index) }
	err := retry(w.ctx, link, fresh, func(link string) error {
		_, err := transfer(w.ctx, http.MethodPut, link, body)
		return err
	})
	if err != nil {
		return err
	}
	w.Chunks++
	w.Bytes += int64(len(body))
	w.buf = w.buf[:0]
	return nil
}

// Reader downloads a backup. It fails when anything is missing or was changed.
type Reader struct {
	ctx   context.Context
	aead  cipher.AEAD
	links []string
	index int
	rest  []byte
}

// NewReader needs the links of all objects, so that a restore does not depend on the server any more.
func NewReader(ctx context.Context, key []byte, links []string) (*Reader, error) {
	aead, err := newAEAD(key)
	if err != nil {
		return nil, err
	}
	return &Reader{ctx: ctx, aead: aead, links: links}, nil
}

func (r *Reader) Read(out []byte) (int, error) {
	for len(r.rest) == 0 {
		if r.index == len(r.links) {
			return 0, io.EOF
		}
		link := r.links[r.index]
		var data []byte
		same := func() (string, error) { return link, nil }
		err := retry(r.ctx, link, same, func(link string) (err error) {
			data, err = transfer(r.ctx, http.MethodGet, link, nil)
			return err
		})
		if err != nil {
			return 0, err
		}
		size := r.aead.NonceSize()
		if len(data) < size {
			return 0, errors.New("the backup is damaged")
		}
		where := position(r.index, r.index == len(r.links)-1)
		if r.rest, err = r.aead.Open(data[size:size], data[:size], data[size:], where); err != nil {
			return 0, errors.New("the backup is damaged or was encrypted with another key")
		}
		r.index++
	}
	n := copy(out, r.rest)
	r.rest = r.rest[n:]
	return n, nil
}
