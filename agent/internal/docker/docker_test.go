package docker

import (
	"net"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

const (
	digestA = "sha256:aaaa"
	digestB = "sha256:bbbb"
)

// serveSocket answers GET requests on a unix socket like the Docker Engine API.
func serveSocket(t *testing.T, answers map[string]string) *Client {
	t.Helper()
	// Socket paths have a short length limit, which t.TempDir can exceed.
	dir, err := os.MkdirTemp("", "duc")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "docker.sock")
	listener, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			t.Errorf("%s %s", r.Method, r.URL)
		}
		body, ok := answers[r.URL.Path]
		if !ok {
			w.WriteHeader(http.StatusNotFound)
			body = `{"message":"no such object"}`
		}
		_, _ = w.Write([]byte(body))
	})}
	go server.Serve(listener)
	t.Cleanup(func() { server.Close(); os.RemoveAll(dir) })
	client, err := NewClient("unix://" + path)
	if err != nil {
		t.Fatal(err)
	}
	return client
}

func compose(project, service string) string {
	return `{"com.docker.compose.project":"` + project + `","com.docker.compose.service":"` + service + `"}`
}

func TestInventory(t *testing.T) {
	client := serveSocket(t, map[string]string{
		"/version": `{"Version":"29.1.0"}`,
		"/containers/json": `[
			{"Id":"c1","Names":["/web-nginx-2"],"Image":"sha256:i1","ImageID":"sha256:i1","State":"exited","Labels":` + compose("web", "nginx") + `},
			{"Id":"c2","Names":["/web-nginx-1"],"ImageID":"sha256:i1","State":"running","Labels":` + compose("web", "nginx") + `},
			{"Id":"c3","Names":["/web-app-1"],"ImageID":"sha256:i2","State":"running","Labels":{"coolify.resourceName":"My-App","com.docker.compose.project":"web","com.docker.compose.service":"app"}},
			{"Id":"c4","Names":["/web-app-run-1"],"ImageID":"sha256:i2","State":"running","Labels":{"com.docker.compose.oneoff":"True","com.docker.compose.project":"web","com.docker.compose.service":"app"}},
			{"Id":"c5","Names":["/portainer"],"ImageID":"sha256:gone","State":"running","Labels":{}},
			{"Id":"c6","Names":["/removed"],"ImageID":"sha256:i1","State":"running","Labels":{}}]`,
		"/containers/c1/json": `{"Config":{"Image":"nginx:1.27"}}`,
		"/containers/c2/json": `{"Config":{"Image":"nginx:1.27"}}`,
		"/containers/c3/json": `{"Config":{"Image":"web-app"}}`,
		"/containers/c5/json": `{"Config":{"Image":"portainer/portainer-ce"}}`,
		"/images/sha256:i1/json": `{"Created":"2026-01-01T00:00:00Z","RepoDigests":["mirror/nginx@` + digestB + `","nginx@` + digestA + `"],
			"Config":{"Labels":{"org.opencontainers.image.version":"1.27.3","private":"x"},"Env":["NGINX_VERSION=1.27.3","SECRET=x"]}}`,
		"/images/sha256:i2/json": `{"RepoDigests":["web-app@` + digestB + `"],"Config":{"Labels":{"com.docker.compose.project":"web"}}}`,
	})
	inv := client.Inventory(t.Context())
	if inv.Error != "" || inv.DockerVersion != "29.1.0" || len(inv.Items) != 3 {
		t.Fatalf("got %+v", inv)
	}
	byName := map[string]Item{}
	for _, item := range inv.Items {
		byName[item.Service] = item
	}
	nginx := byName["nginx"]
	if nginx.Container != "web-nginx-1" || nginx.Replicas != 2 || nginx.State != "running" || nginx.Image != "nginx:1.27" {
		t.Errorf("nginx: %+v", nginx)
	}
	if !reflect.DeepEqual(nginx.Digests, []string{digestA}) {
		t.Errorf("digests: %v", nginx.Digests)
	}
	if len(nginx.Labels) != 1 || !reflect.DeepEqual(nginx.Env, map[string]string{"NGINX_VERSION": "1.27.3"}) {
		t.Errorf("sent too much: %v %v", nginx.Labels, nginx.Env)
	}
	if app := byName["app"]; len(app.Digests) != 0 {
		t.Errorf("image built by compose has digests: %v", app.Digests)
	} else if app.ResourceName != "My-App" || nginx.ResourceName != "" {
		t.Errorf("resource names: %q, %q", app.ResourceName, nginx.ResourceName)
	}
	if single := byName["portainer"]; single.Project != "" || len(single.Digests) != 0 {
		t.Errorf("portainer: %+v", single)
	}
}

func TestUnreachableDocker(t *testing.T) {
	client, err := NewClient("unix:///nonexistent/docker.sock")
	if err != nil {
		t.Fatal(err)
	}
	inv := client.Inventory(t.Context())
	if !strings.Contains(inv.Error, "does not exist") || inv.Items == nil {
		t.Fatalf("got %+v", inv)
	}
	if _, err := NewClient("ssh://host"); err == nil {
		t.Fatal("ssh accepted")
	}
}

func TestPickDigests(t *testing.T) {
	cases := []struct {
		name string
		repo []string
		want []string
	}{
		{"docker.io/library/nginx:1", []string{"nginx@" + digestA, "other@" + digestB}, []string{digestA}},
		{"localhost:5000/app", []string{"localhost:5000/app@" + digestA}, []string{digestA}},
		{"renamed:1", []string{"nginx@" + digestA}, []string{digestA}},
		{"nginx", nil, []string{}},
	}
	for _, c := range cases {
		if got := pickDigests(c.name, c.repo); !reflect.DeepEqual(got, c.want) {
			t.Errorf("%s: got %v", c.name, got)
		}
	}
}

func TestSwarmServices(t *testing.T) {
	project, service := owner(container{Labels: map[string]string{
		"com.docker.swarm.service.name": "shop_web",
		"com.docker.stack.namespace":    "shop",
	}})
	if project != "shop" || service != "web" {
		t.Fatalf("got %q %q", project, service)
	}
}

func TestTrialContainerIsNotReported(t *testing.T) {
	got := withoutTrials([]container{
		{ID: "new", Names: []string{"/web"}, State: "running"},
		{ID: "old", Names: []string{"/web" + oldSuffix}, State: "exited"},
		{ID: "db", Names: []string{"/db"}, State: "exited"},
	})
	want := []container{{ID: "old", Names: []string{"web"}, State: "running"}, {ID: "db", Names: []string{"/db"}, State: "exited"}}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("got %+v", got)
	}
}
