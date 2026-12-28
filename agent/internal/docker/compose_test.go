package docker

import (
	"strings"
	"testing"
)

func TestSetImage(t *testing.T) {
	const from, to = "forgejo:15", "forgejo:17.0.1"
	for name, file := range map[string]string{
		"plain":    "services:\n  # forgejo:15\n  app:\n    image: forgejo:15 # keep\n    ports: [ \"80:80\" ]\n",
		"quoted":   "services:\r\n  app:\r\n    image: \"forgejo:15\"\r\n",
		"single":   "services: {other: {image: 'forgejo:15'}, app: {environment: {NOTE: \"ä\"}, image: 'forgejo:15'}}",
		"quoted ä": "services:\n  \"app\": { x-ä: é, image: forgejo:15 }\n",
	} {
		got, found, err := setImage([]byte(file), "app", from, to)
		at := strings.LastIndex(file, from)
		if want := file[:at] + to + file[at+len(from):]; err != nil || !found || string(got) != want {
			t.Errorf("%s: got %q, %v, %v", name, got, found, err)
		}
	}
	for file, problem := range map[string]string{
		"services: {app: {image: \"forgejo:${TAG:-15}\"}}":        "variable",
		"services: {app: {image: &x forgejo:15}, b: {image: *x}}": "share",
		"services: {b: {image: &x forgejo:15}, app: {image: *x}}": "share",
		"services: {app: {image: forgejo:14}}":                    "forgejo:14",
		"services: {app: {image: \"forgejo\\u003a15\"}}":          "unusual",
		"services: {app: {image: !!str forgejo:15}}":              "unusual",
		"services: [": "cannot be read",
	} {
		if got, _, err := setImage([]byte(file), "app", from, to); err == nil || !strings.Contains(err.Error(), problem) {
			t.Errorf("%s: got %q, %v", file, got, err)
		}
	}
	for _, file := range []string{"", "services: {b: {image: forgejo:15}}", "x: &x {image: forgejo:15}\nservices: {app: {<<: *x}}"} {
		if got, found, err := setImage([]byte(file), "app", from, to); got != nil || found || err != nil {
			t.Errorf("%s: got %q, %v, %v", file, got, found, err)
		}
	}
	if got, found, err := setImage([]byte("services: {app: {image: forgejo:17.0.1}}"), "app", from, to); got != nil || !found || err != nil {
		t.Errorf("got %q, %v, %v", got, found, err)
	}
}

func TestNextImage(t *testing.T) {
	for _, test := range []struct{ image, tag, want string }{
		{"nginx:1.27", "", "nginx:1.27"},
		{"localhost:5000/app:1", "2", "localhost:5000/app:2"},
		{"nginx:1.27", "1.29@sha256:x", ""},
		{"nginx:1.27", "x\n    privileged: true", ""},
		{"nginx:1.27@sha256:x", "1.29", ""},
	} {
		got, err := Target{Image: test.image, Tag: test.tag}.next()
		if (err == nil) != (test.want != "") || (err == nil && got != test.want) {
			t.Errorf("%+v: got %q, %v", test, got, err)
		}
	}
}

func TestComposeFiles(t *testing.T) {
	d := details{Config: object{"Labels": object{
		"com.docker.compose.project.config_files": "/srv/app/compose.yml, override.yml",
		"com.docker.compose.project.working_dir":  "/srv/app",
	}}}
	if got := strings.Join(d.composeFiles(), " "); got != "/srv/app/compose.yml /srv/app/override.yml" {
		t.Errorf("got %s", got)
	}
}
