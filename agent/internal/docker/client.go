// Package docker reads containers and images from the Docker Engine API. It never changes anything.
package docker

import (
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
	"syscall"
	"time"
)

const (
	defaultHost = "unix:///var/run/docker.sock"
	maxBody     = 64 << 20
)

// Client talks to the Docker Engine API with GET requests only.
type Client struct {
	http *http.Client
	base string
	host string
	// names caches the image name of a container, which never changes.
	names map[string]string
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
	return &Client{http: client, base: base, host: host, names: map[string]string{}}, nil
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
		var body struct{ Message string }
		_ = json.NewDecoder(io.LimitReader(resp.Body, 4096)).Decode(&body)
		return fmt.Errorf("Docker returned HTTP %d for %s %s", resp.StatusCode, path, body.Message)
	}
	return json.NewDecoder(io.LimitReader(resp.Body, maxBody)).Decode(target)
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
