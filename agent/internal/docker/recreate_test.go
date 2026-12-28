package docker

import (
	"encoding/json"
	"os"
	"reflect"
	"testing"
	"time"
)

func decode[T any](t *testing.T, text string) (value T) {
	t.Helper()
	if err := json.Unmarshal([]byte(text), &value); err != nil {
		t.Fatal(err)
	}
	return value
}

func TestCreateBodyKeepsOwnSettingsOnly(t *testing.T) {
	d := decode[details](t, `{"Id":"abcdef1234567890","Image":"sha256:old","Name":"/web",
		"Config":{"Hostname":"abcdef123456","Image":"app:1","Env":["PATH=/bin","VERSION=1","OWN=x"],
			"Cmd":["own"],"Entrypoint":["/start"],"User":"","WorkingDir":"/app","Future":true,
			"Labels":{"version":"1","own":"y","com.docker.compose.image":"sha256:old"},"Volumes":{"/cache":{}}},
		"HostConfig":{"NetworkMode":"front","Binds":["data:/data:rw"],"Mounts":[{"Type":"volume","Target":"/m"}],"Memory":5},
		"Mounts":[{"Type":"volume","Name":"data","Destination":"/data","RW":true},
			{"Type":"volume","Name":"anon","Destination":"/cache","RW":true},
			{"Type":"volume","Name":"anon2","Destination":"/m","RW":true}],
		"NetworkSettings":{"Networks":{
			"front":{"Aliases":["web","abcdef123456"],"IPAddress":"10.0.0.2","MacAddress":"02:42","IPAMConfig":{"IPv4Address":"10.0.0.2"}},
			"back":{"Aliases":null,"MacAddress":"02:43"}}}}`)
	old := decode[imageDetails](t, `{"Id":"sha256:old","Config":{"Env":["PATH=/bin","VERSION=1"],"Cmd":["run"],
		"Entrypoint":["/start"],"WorkingDir":"/app","Labels":{"version":"1"},"Volumes":{"/cache":{}}}}`)

	first, rest := endpoints(d, func(network string) bool { return network == "back" })
	body, err := createBody(d, old, imageDetails{ID: "sha256:new"}, first)
	if err != nil {
		t.Fatal(err)
	}
	want := `{"Image":"app:1","Env":["OWN=x"],"Cmd":["own"],"Future":true,"User":"","ExposedPorts":{},"Volumes":{},
		"Labels":{"own":"y","com.docker.compose.image":"sha256:new"},
		"HostConfig":{"NetworkMode":"front","Binds":["data:/data:rw","anon:/cache"],"Memory":5,
			"Mounts":[{"Type":"volume","Target":"/m","Source":"anon2"}]},
		"NetworkingConfig":{"EndpointsConfig":{"front":{"Aliases":["web"],"IPAMConfig":{"IPv4Address":"10.0.0.2"}}}}}`
	if got := decode[object](t, string(body)); !reflect.DeepEqual(got, decode[object](t, want)) {
		t.Errorf("got %s", body)
	}
	if len(rest) != 1 || rest["back"]["MacAddress"] != "02:43" {
		t.Errorf("got %v", rest)
	}
}

func TestRefusesContainersThatCannotBeRestored(t *testing.T) {
	for _, text := range []string{
		`{"HostConfig":{"AutoRemove":true}}`,
		`{"HostConfig":{"Links":["/db:/web/db"]}}`,
		`{"Config":{"Labels":{"com.docker.swarm.service.name":"web"}}}`,
	} {
		if decode[details](t, text).checkSupported() == nil {
			t.Errorf("accepted %s", text)
		}
	}
	if err := decode[details](t, `{"HostConfig":{"AutoRemove":false}}`).checkSupported(); err != nil {
		t.Error(err)
	}
}

func TestSocketProxyIsRecognized(t *testing.T) {
	d := decode[details](t, `{"Name":"/proxy","NetworkSettings":{"Networks":{"n":{"Aliases":["docker-api"]}}}}`)
	for host, want := range map[string]bool{
		"tcp://docker-api:2375": true, "tcp://proxy:2375": true, "tcp://other:2375": false, "unix:///proxy": false,
	} {
		if got := (&Client{host: host}).reachedThrough(d); got != want {
			t.Errorf("%s: got %v", host, got)
		}
	}
}

func TestFindsItsOwnContainer(t *testing.T) {
	inspect := func(id string, args []string, started time.Time) string {
		text, _ := json.Marshal(object{"Id": id, "Path": args[0], "Args": args[1:], "State": object{"StartedAt": started}})
		return string(text)
	}
	client := serveSocket(t, map[string]string{
		"/containers/json":          `[{"Id":"other"},{"Id":"replaced"},{"Id":"own"},{"Id":"removed"}]`,
		"/containers/other/json":    inspect("other", []string{"sh"}, startedAt),
		"/containers/replaced/json": inspect("replaced", os.Args, startedAt.Add(-time.Hour)),
		"/containers/own/json":      inspect("own", os.Args, startedAt.Add(-300*time.Millisecond)),
	})
	if id, err := client.self(t.Context()); id != "own" || err != nil {
		t.Errorf("got %q, %v", id, err)
	}
}
