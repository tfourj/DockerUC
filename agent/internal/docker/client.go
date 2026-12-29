// Package docker reads containers and images from the Docker Engine API, and replaces containers with newer builds
// of their image when the owner of the machine allowed it.
package docker

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	defaultHost = "unix:///var/run/docker.sock"
	maxBody     = 64 << 20
)

// Client talks to the Docker Engine API. Reading never changes anything.
type Client struct {
	http *http.Client
	// slow has no time limit of its own, for pulling images and stopping containers.
	slow *http.Client
	base string
	host string
	// names caches the image name of a container, which never changes.
	names map[string]string
	// swapping is held while a container's name moves to its replacement.
	swapping sync.RWMutex
	// StateDir keeps the ids of containers that are stopped for a backup or restore.
	StateDir string
	// ServerURL is the address of DockerUC, to recognize its own container.
	ServerURL string
	// BackupPaths are the folders the owner allowed scripts to add to backups.
	BackupPaths []string
	// engaged are the projects that are being changed.
	engaged   map[string]bool
	engagedMu sync.Mutex
	// selfID is the container this agent runs in, once it was looked up.
	selfID *string
}

// NewClient connects to DOCKER_HOST: a unix socket, or tcp:// for example of a socket proxy.
func NewClient(host string) (*Client, error) {
	if host == "" {
		host = defaultHost
	}
	u, err := url.Parse(host)
	if err != nil {
		return nil, fmt.Errorf("DOCKER_HOST is invalid: %w", err)
	}
	transport := &http.Transport{}
	base := "http://docker"
	switch u.Scheme {
	case "unix":
		transport.DialContext = func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", u.Path)
		}
	case "tcp", "http":
		base = "http://" + u.Host
	default:
		return nil, fmt.Errorf("DOCKER_HOST %q is not supported, use unix:// or tcp://", host)
	}
	client := &http.Client{Transport: transport, Timeout: 30 * time.Second}
	return &Client{
		http:    client,
		slow:    &http.Client{Transport: transport},
		base:    base,
		host:    host,
		names:   map[string]string{},
		engaged: map[string]bool{},
	}, nil
}

var errNotFound = errors.New("not found")

func (c *Client) get(ctx context.Context, path string, target any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.base+path, nil)
	if err != nil {
		return err
	}
	resp, err := c.http.Do(req)
	if err != nil {
		return c.explain(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		return errNotFound
	}
	if resp.StatusCode != http.StatusOK {
		return httpError(resp, path)
	}
	return json.NewDecoder(io.LimitReader(resp.Body, maxBody)).Decode(target)
}

func httpError(resp *http.Response, path string) error {
	var body struct{ Message string }
	_ = json.NewDecoder(io.LimitReader(resp.Body, 4096)).Decode(&body)
	path, _, _ = strings.Cut(path, "?")
	return fmt.Errorf("Docker returned HTTP %d for %s %s", resp.StatusCode, path, body.Message)
}

// request sends a request that changes something and returns the open response when Docker accepted it.
func (c *Client) request(ctx context.Context, method, path string, body []byte) (*http.Response, error) {
	if body == nil {
		return c.stream(ctx, method, path, nil)
	}
	return c.stream(ctx, method, path, bytes.NewReader(body))
}

func (c *Client) stream(ctx context.Context, method, path string, body io.Reader) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, method, c.base+path, body)
	if err != nil {
		return nil, err
	}
	switch {
	case method == http.MethodPut:
		req.Header.Set("Content-Type", "application/x-tar")
	case body != nil:
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := c.slow.Do(req)
	if err != nil {
		return nil, c.explain(err)
	}
	// Docker answers 304 when a container is started or stopped already.
	if resp.StatusCode < 300 || resp.StatusCode == http.StatusNotModified {
		return resp, nil
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound && !strings.Contains(path, "/create") {
		return nil, errNotFound
	}
	return nil, httpError(resp, path)
}

func (c *Client) send(ctx context.Context, method, path string, body []byte, target any) error {
	resp, err := c.request(ctx, method, path, body)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if target == nil {
		return nil
	}
	return json.NewDecoder(io.LimitReader(resp.Body, maxBody)).Decode(target)
}

func (c *Client) sendJSON(ctx context.Context, path string, value, target any) error {
	body, err := json.Marshal(value)
	if err != nil {
		return err
	}
	return c.send(ctx, http.MethodPost, path, body, target)
}

// pull downloads an image. Docker reports its progress, and an error only at the end of it.
func (c *Client) pull(ctx context.Context, name, platform string) error {
	query := url.Values{"fromImage": {name}}
	if platform != "" {
		query.Set("platform", platform)
	}
	resp, err := c.request(ctx, http.MethodPost, "/images/create?"+query.Encode(), nil)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	decoder := json.NewDecoder(resp.Body)
	for {
		var line struct{ Error string }
		if err := decoder.Decode(&line); errors.Is(err, io.EOF) {
			return nil
		} else if err != nil {
			return err
		}
		if line.Error != "" {
			return errors.New(line.Error)
		}
	}
}

// explain turns connection errors into something to act on.
func (c *Client) explain(err error) error {
	switch {
	case errors.Is(err, os.ErrPermission):
		return fmt.Errorf("no permission to open %s", c.host)
	case errors.Is(err, os.ErrNotExist):
		return fmt.Errorf("%s does not exist, is Docker installed and the socket mounted?", c.host)
	case errors.Is(err, syscall.ECONNREFUSED):
		return fmt.Errorf("nothing listens on %s, is Docker running?", c.host)
	}
	return err
}

// Hostname is the name of the machine Docker runs on, empty when it cannot be read.
func (c *Client) Hostname(ctx context.Context) string {
	var info struct{ Name string }
	if err := c.get(ctx, "/info", &info); err != nil {
		return ""
	}
	return strings.TrimSpace(info.Name)
}
