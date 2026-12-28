package docker

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// These tests replace real containers. They only run with DOCKERUC_TEST_DOCKER=1, use their own registry, images and
// containers, all named duc-live, and remove them afterwards.

const liveRegistry = "localhost:5597"

func run(t *testing.T, args ...string) string {
	t.Helper()
	out, err := exec.Command("docker", args...).CombinedOutput()
	if err != nil {
		t.Fatalf("docker %s: %v\n%s", strings.Join(args, " "), err, out)
	}
	return strings.TrimSpace(string(out))
}

func quiet(args ...string) { _ = exec.Command("docker", args...).Run() }

type live struct {
	client *Client
	dir    string
}

func newLive(t *testing.T) live {
	t.Helper()
	if os.Getenv("DOCKERUC_TEST_DOCKER") != "1" {
		t.Skip("set DOCKERUC_TEST_DOCKER=1 to replace real containers")
	}
	// Recover would finish an update that a real agent is in the middle of.
	if names := run(t, "ps", "-a", "--filter", "name="+oldSuffix, "--format", "{{.Names}}"); names != "" {
		t.Fatalf("another update is running: %s", names)
	}
	steadyTime, healthTime = 3*time.Second, 30*time.Second
	client, err := NewClient(run(t, "context", "inspect", "--format", "{{.Endpoints.docker.Host}}"))
	if err != nil {
		t.Fatal(err)
	}
	l := live{client: client, dir: t.TempDir()}
	run(t, "run", "-d", "--rm", "--name", "duc-live-registry", "-p", "127.0.0.1:5597:5000", "registry:3")
	t.Cleanup(func() {
		quiet("compose", "-p", "duc-live", "down", "-v", "-t", "1")
		quiet("stop", "-t", "1", "duc-live-registry")
	})
	time.Sleep(time.Second)
	return l
}

func (l live) write(t *testing.T, name, content string) string {
	t.Helper()
	path := filepath.Join(l.dir, name)
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	return path
}

// publish builds an image, points app:latest at it in the registry only and returns its digest.
func (l live) publish(t *testing.T, version, command string) string {
	t.Helper()
	file := l.write(t, "Dockerfile", `FROM alpine:3.22
ENV APP_VERSION=`+version+`
LABEL org.opencontainers.image.version=`+version+`
RUN mkdir -p /anonymous && echo `+version+` > /version
VOLUME /anonymous
CMD `+command+`
`)
	repo := liveRegistry + "/duc-live/app"
	built := repo + ":build"
	run(t, "build", "-q", "-t", built, "-f", file, l.dir)
	run(t, "push", "-q", built)
	run(t, "image", "rm", "-f", built)

	digest := l.publishAs(t, "build", "latest")
	t.Cleanup(func() { quiet("image", "rm", "-f", repo+"@"+digest, repo+":latest") })
	return digest
}

// publishAs points a tag in the registry at another tag or digest.
func (l live) publishAs(t *testing.T, from, to string) string {
	t.Helper()
	manifests := "http://" + liveRegistry + "/v2/duc-live/app/manifests/"
	accept := "application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, " +
		"application/vnd.docker.distribution.manifest.v2+json"
	request, _ := http.NewRequest(http.MethodGet, manifests+from, nil)
	request.Header.Set("Accept", accept)
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	request, _ = http.NewRequest(http.MethodPut, manifests+to, response.Body)
	request.Header.Set("Content-Type", response.Header.Get("Content-Type"))
	put, err := http.DefaultClient.Do(request)
	if err != nil || put.StatusCode != http.StatusCreated {
		t.Fatalf("could not publish: %v %v", put, err)
	}
	put.Body.Close()
	return response.Header.Get("Docker-Content-Digest")
}

// useHelper builds the program that runs in helper containers.
func useHelper(t *testing.T, dir string) {
	t.Helper()
	helper := filepath.Join(dir, "helper")
	build := exec.Command("go", "build", "-o", helper, "../../cmd/dockeruc-agent")
	build.Env = append(os.Environ(), "GOOS=linux", "CGO_ENABLED=0")
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
	executable = func() (string, error) { return helper, nil }
}

const serve = `["sh","-c","while true; do sleep 1; done"]`

const liveCompose = `
services:
  app:
    image: ` + liveRegistry + `/duc-live/app:latest
    hostname: my-host
    restart: unless-stopped
    stop_grace_period: 1s
    environment: { OWN: "yes" }
    ports: ["127.0.0.1:5596:80"]
    mem_limit: 64m
    cap_drop: [NET_RAW]
    volumes: ["data:/data", "./:/config:ro"]
    healthcheck: { test: ["CMD", "test", "-f", "/version"], interval: 1s }
    networks:
      front: { aliases: [web] }
      back: { ipv4_address: 172.31.97.10 }
networks:
  front:
  back: { ipam: { config: [{ subnet: 172.31.97.0/24 }] } }
volumes:
  data:
`

const facts = `{{.Config.Hostname}} {{.HostConfig.RestartPolicy.Name}} {{.HostConfig.Memory}} {{.HostConfig.CapDrop}} ` +
	`{{json .HostConfig.PortBindings}} {{(index .NetworkSettings.Networks "duc-live_back").IPAddress}} ` +
	`{{len .NetworkSettings.Networks}} {{.Config.StopTimeout}} {{index .Config.Labels "com.docker.compose.config-hash"}} ` +
	`{{range .Mounts}}{{if eq .Destination "/anonymous"}}{{.Name}}{{end}}{{end}}`

func TestLiveUpdate(t *testing.T) {
	l := newLive(t)
	l.publish(t, "1", serve)
	file := l.write(t, "compose.yml", liveCompose)
	run(t, "compose", "-p", "duc-live", "-f", file, "up", "-d", "--wait")
	const name = "duc-live-app-1"
	run(t, "exec", name, "sh", "-c", "echo kept > /data/f; echo kept > /anonymous/f")
	before := run(t, "inspect", "--format", facts, name)
	// Compose does not know it as anonymous any more once the container was replaced.
	anonymous := before[strings.LastIndex(before, " ")+1:]
	t.Cleanup(func() {
		quiet("compose", "-p", "duc-live", "down", "-v", "-t", "1")
		quiet("volume", "rm", anonymous)
	})
	target := Target{Project: "duc-live", Service: "app", Image: liveRegistry + "/duc-live/app:latest"}
	update := func(digest string) (Outcome, error) {
		target.Digest = digest
		ctx, cancel := context.WithTimeout(t.Context(), 2*time.Minute)
		defer cancel()
		return l.client.Update(ctx, target)
	}
	version := func() string {
		return run(t, "exec", name, "sh", "-c", "cat /version /data/f /anonymous/f; echo $APP_VERSION $OWN")
	}

	second := l.publish(t, "2", serve)
	outcome, err := update(second)
	if err != nil || !outcome.Updated {
		t.Fatalf("got %+v, %v", outcome, err)
	}
	if got := version(); got != "2\nkept\nkept\n2 yes" {
		t.Errorf("new container has %q", got)
	}
	if after := run(t, "inspect", "--format", facts, name); after != before {
		t.Errorf("settings changed\nbefore %s\nafter  %s", before, after)
	}
	run(t, "exec", name, "sh", "-c", "getent hosts web && getent hosts app")
	if left := run(t, "ps", "-aq", "--filter", "name=duc-live.*"+oldSuffix); left != "" {
		t.Errorf("left behind %s", left)
	}
	// Compose must see nothing to do, or it would replace the container again.
	id := run(t, "inspect", "--format", "{{.Id}}", name)
	run(t, "compose", "-p", "duc-live", "-f", file, "up", "-d", "--wait")
	if run(t, "inspect", "--format", "{{.Id}}", name) != id {
		t.Error("compose created the container again")
	}
	if outcome, err := update(second); err != nil || outcome.Updated {
		t.Errorf("second run got %+v, %v", outcome, err)
	}

	for _, broken := range []string{`["sh","-c","exit 3"]`, `["sh","-c","rm /version; while true; do sleep 1; done"]`} {
		outcome, err = update(l.publish(t, "broken", broken))
		if err == nil || !outcome.RolledBack || outcome.Updated {
			t.Errorf("broken build got %+v, %v", outcome, err)
		}
		t.Log(err)
		if got := version(); got != "2\nkept\nkept\n2 yes" || run(t, "inspect", "--format", "{{.Id}}", name) != id {
			t.Errorf("not restored: %q", got)
		}
		run(t, "compose", "-p", "duc-live", "-f", file, "up", "-d", "--wait", "--pull", "never")
		if run(t, "inspect", "--format", "{{.Id}}", name) != id {
			t.Error("compose replaced the restored container")
		}
	}

	// An agent that stopped between the steps of an update puts the old container back.
	run(t, "rename", name, name+oldSuffix)
	run(t, "stop", "-t", "1", name+oldSuffix)
	if err := l.client.Recover(t.Context()); err != nil {
		t.Fatal(err)
	}
	if got := run(t, "inspect", "--format", "{{.Id}} {{.State.Running}}", name); got != id+" true" {
		t.Errorf("not recovered: %s", got)
	}

	if _, err := update("sha256:" + strings.Repeat("0", 64)); err == nil {
		t.Error("a build that does not exist was accepted")
	}
	target.Image = "alpine:latest"
	if _, err := update(second); err == nil {
		t.Error("another image was accepted")
	}
	if run(t, "inspect", "--format", "{{.Id}}", name) != id {
		t.Error("a refused update changed the container")
	}
}

const liveVersionCompose = `
services:
  # app:1 is what runs first
  app:
    image: "` + liveRegistry + `/duc-live/app:1" # keep this
    stop_grace_period: 1s
    volumes: ["data:/data"]
volumes:
  data:
`

func TestLiveVersion(t *testing.T) {
	l := newLive(t)
	l.client.StateDir = t.TempDir()
	useHelper(t, l.dir)
	repo := liveRegistry + "/duc-live/app"
	release := func(tag, command string) string {
		digest := l.publish(t, tag, command)
		l.publishAs(t, digest, tag)
		t.Cleanup(func() { quiet("image", "rm", "-f", repo+":"+tag) })
		return digest
	}
	first, second, broken := release("1", serve), release("2", serve), release("3", `["sh","-c","exit 3"]`)
	file := l.write(t, "compose.yml", liveVersionCompose)
	if err := os.Chmod(file, 0o640); err != nil {
		t.Fatal(err)
	}
	run(t, "compose", "-p", "duc-live", "-f", file, "up", "-d", "--wait", "--quiet-pull")
	const name = "duc-live-app-1"
	anonymous := run(t, "inspect", "--format",
		`{{range .Mounts}}{{if eq .Destination "/anonymous"}}{{.Name}}{{end}}{{end}}`, name)
	t.Cleanup(func() {
		quiet("compose", "-p", "duc-live", "down", "-v", "-t", "1")
		quiet("volume", "rm", anonymous)
	})
	run(t, "exec", name, "sh", "-c", "echo one > /data/f")
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Minute)
	defer cancel()
	// check compares what runs and that nothing but the tag changed in the file.
	check := func(version string) {
		t.Helper()
		data, err := os.ReadFile(file)
		want := strings.Replace(liveVersionCompose, `/duc-live/app:1"`, "/duc-live/app:"+version+`"`, 1)
		if err != nil || string(data) != want {
			t.Errorf("compose file has %s, %v", data, err)
		}
		if info, err := os.Stat(file); err != nil || info.Mode().Perm() != 0o640 {
			t.Errorf("got mode %v, %v", info.Mode(), err)
		}
		got := run(t, "inspect", "--format", "{{.Config.Image}} {{.State.Running}}", name)
		if got != repo+":"+version+" true" || run(t, "exec", name, "cat", "/version") != version {
			t.Errorf("got %s, want version %s", got, version)
		}
		if left := run(t, "ps", "-aq", "--filter", "label="+helperLabel); left != "" {
			t.Errorf("helpers are left: %s", left)
		}
	}
	update := func(from, to, digest string) (Outcome, error) {
		return l.client.Update(ctx, Target{Project: "duc-live", Service: "app", Image: repo + ":" + from, Tag: to, Digest: digest})
	}

	out := &memory{}
	open := func() (io.WriteCloser, error) { return out, nil }
	if _, err := l.client.Backup(ctx, BackupOptions{Scope: Scope{Project: "duc-live"}}, open); err != nil {
		t.Fatal(err)
	}
	if outcome, err := update("1", "2", second); err != nil || !outcome.Updated {
		t.Fatalf("got %+v, %v", outcome, err)
	}
	check("2")
	if outcome, err := update("2", "3", broken); err == nil || !outcome.RolledBack {
		t.Errorf("broken version got %+v, %v", outcome, err)
	} else {
		t.Log(err)
	}
	check("2")
	run(t, "compose", "-p", "duc-live", "-f", file, "up", "-d", "--wait", "--pull", "never")
	check("2")

	// An agent that stopped while the new version was not running yet.
	l.write(t, "compose.yml", strings.Replace(liveVersionCompose, "/duc-live/app:1", "/duc-live/app:3", 1))
	run(t, "rename", name, name+oldSuffix)
	run(t, "stop", "-t", "1", name+oldSuffix)
	run(t, "create", "--tmpfs", "/anonymous", "--name", name, repo+":3")
	if err := l.client.Recover(ctx); err != nil {
		t.Fatal(err)
	}
	check("2")

	// The backup from before the update brings back data, version and compose file.
	run(t, "exec", name, "sh", "-c", "echo two > /data/f")
	images := []ServiceImage{{Service: "app", Image: repo + ":1", Digest: first}}
	if err := l.client.Restore(ctx, Scope{Project: "duc-live"}, images, bytes.NewReader(out.Bytes())); err != nil {
		t.Fatal(err)
	}
	check("1")
	if got := run(t, "exec", name, "cat", "/data/f"); got != "one" {
		t.Errorf("data is %s", got)
	}

	// A version that comes from a variable is refused before anything changes.
	id := run(t, "inspect", "--format", "{{.Id}}", name)
	l.write(t, "compose.yml", strings.Replace(liveVersionCompose, "app:1\"", "app:${TAG:-1}\"", 1))
	if _, err := update("1", "2", second); err == nil || !strings.Contains(err.Error(), "variable") {
		t.Errorf("got %v", err)
	} else {
		t.Log(err)
	}
	if run(t, "inspect", "--format", "{{.Id}}", name) != id {
		t.Error("a refused update changed the container")
	}
}
