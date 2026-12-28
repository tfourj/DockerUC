package docker

import (
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"time"
)

// object is a JSON object passed through as Docker returned it, so settings this agent does not know are kept.
type object = map[string]any

// details is what `docker inspect` returns for a container, as far as it is needed to create it again.
type details struct {
	ID    string `json:"Id"`
	Name  string
	Image string
	Path  string
	Args  []string
	State struct {
		Status     string
		Running    bool
		Restarting bool
		ExitCode   int
		StartedAt  time.Time
		Health     *struct{ Status string }
	}
	RestartCount    int
	Config          object
	HostConfig      object
	Mounts          []mount
	NetworkSettings struct{ Networks map[string]object }
}

type mount struct {
	Type        string
	Name        string
	Source      string
	Destination string
	RW          bool
}

type imageDetails struct {
	ID           string `json:"Id"`
	Os           string
	Architecture string
	RepoDigests  []string
	Variant      string
	Config       object
	// Manifests are the builds for each platform, when Docker keeps images in containerd.
	Manifests []struct {
		ID        string
		Kind      string
		Available bool
		ImageData struct {
			Platform struct{ OS, Architecture string }
		}
	}
}

const composeImageLabel = "com.docker.compose.image"

// composeImage is what Compose notes on a container to tell later whether its image is up to date: the id of the
// image or, with containerd, of the build for this platform. The replaced container shows which one is used.
func composeImage(d details, old, next imageDetails) string {
	if d.label(composeImageLabel) == d.Image {
		return next.ID
	}
	for _, m := range next.Manifests {
		platform := m.ImageData.Platform
		if m.Kind == "image" && m.Available && platform.OS == old.Os && platform.Architecture == old.Architecture {
			return m.ID
		}
	}
	return next.ID
}

func str(o object, key string) string {
	value, _ := o[key].(string)
	return value
}

func sub(o object, key string) object {
	value, _ := o[key].(object)
	return value
}

func list(o object, key string) []any {
	value, _ := o[key].([]any)
	return value
}

func (d details) name() string        { return strings.TrimPrefix(d.Name, "/") }
func (d details) networkMode() string { return str(d.HostConfig, "NetworkMode") }

func (d details) label(key string) string { return str(sub(d.Config, "Labels"), key) }

// checkSupported refuses containers that cannot be created again safely.
func (d details) checkSupported() error {
	if d.label("com.docker.swarm.service.name") != "" {
		return errors.New("Swarm services are updated with docker service update")
	}
	if remove, _ := d.HostConfig["AutoRemove"].(bool); remove {
		return errors.New("the container is removed when it stops, so a failed update could not be undone")
	}
	if len(list(d.HostConfig, "Links")) > 0 {
		return errors.New("the container uses legacy links")
	}
	return nil
}

// without returns the entries of o that are not the same in base, which came from the image.
func without(o, base object) object {
	out := object{}
	for key, value := range o {
		if other, ok := base[key]; !ok || !reflect.DeepEqual(value, other) {
			out[key] = value
		}
	}
	return out
}

// ownConfig removes what the container took over from its old image, so the new image's own defaults apply.
func ownConfig(d details, old object) object {
	config := without(d.Config, nil)
	for _, key := range []string{"User", "WorkingDir", "StopSignal", "Shell", "Healthcheck"} {
		if reflect.DeepEqual(config[key], old[key]) {
			delete(config, key)
		}
	}
	// An own entrypoint also drops the image's command, so then the command is an own one too.
	if reflect.DeepEqual(config["Entrypoint"], old["Entrypoint"]) {
		delete(config, "Entrypoint")
		if reflect.DeepEqual(config["Cmd"], old["Cmd"]) {
			delete(config, "Cmd")
		}
	}
	for _, key := range []string{"Labels", "ExposedPorts", "Volumes"} {
		config[key] = without(sub(config, key), sub(old, key))
	}
	fromImage := map[any]bool{}
	for _, line := range list(old, "Env") {
		fromImage[line] = true
	}
	env := []any{}
	for _, line := range list(config, "Env") {
		if !fromImage[line] {
			env = append(env, line)
		}
	}
	config["Env"] = env
	for _, key := range []string{"MacAddress", "OnBuild", "ArgsEscaped"} {
		delete(config, key)
	}
	// Without a hostname of its own a container is named after its id.
	hostname := str(config, "Hostname")
	shared := strings.HasPrefix(d.networkMode(), "container:") || str(d.HostConfig, "UTSMode") == "host"
	if shared || (hostname != "" && strings.HasPrefix(d.ID, hostname)) {
		delete(config, "Hostname")
		delete(config, "Domainname")
	}
	return config
}

// keepVolumes returns the host config with the container's anonymous volumes named, so their data moves along.
func keepVolumes(d details) object {
	host := without(d.HostConfig, nil)
	names := map[string]mount{}
	for _, m := range d.Mounts {
		if m.Type == "volume" && m.Name != "" {
			names[m.Destination] = m
		}
	}
	binds := append([]any{}, list(host, "Binds")...)
	for _, bind := range binds {
		if text, ok := bind.(string); ok {
			// source:destination[:options]
			if parts := strings.Split(text, ":"); len(parts) >= 2 {
				delete(names, parts[1])
			}
		}
	}
	mounts := []any{}
	for _, value := range list(host, "Mounts") {
		if m, ok := value.(object); ok {
			target := str(m, "Target")
			if volume, found := names[target]; found && str(m, "Source") == "" {
				m = without(m, nil)
				m["Source"] = volume.Name
				value = m
			}
			delete(names, target)
		}
		mounts = append(mounts, value)
	}
	for destination, volume := range names {
		bind := volume.Name + ":" + destination
		if !volume.RW {
			bind += ":ro"
		}
		binds = append(binds, bind)
	}
	if len(binds) > 0 {
		host["Binds"] = binds
	}
	if len(mounts) > 0 {
		host["Mounts"] = mounts
	}
	return host
}

// assigned are the endpoint fields Docker fills in while a container runs.
var assigned = []string{
	"NetworkID", "EndpointID", "Gateway", "IPAddress", "IPPrefixLen", "IPv6Gateway", "GlobalIPv6Address",
	"GlobalIPv6PrefixLen", "DNSNames",
}

// endpoints splits the networks into the one given when the container is created and those connected afterwards.
// keepMac tells whether a network's MAC address is the user's own choice.
func endpoints(d details, keepMac func(network string) bool) (first, rest map[string]object) {
	first, rest = map[string]object{}, map[string]object{}
	mode := d.networkMode()
	if mode == "host" || mode == "none" || strings.HasPrefix(mode, "container:") {
		return first, rest
	}
	for name, value := range d.NetworkSettings.Networks {
		endpoint := without(value, nil)
		networkID := str(value, "NetworkID")
		for _, key := range assigned {
			delete(endpoint, key)
		}
		if !keepMac(name) {
			delete(endpoint, "MacAddress")
		}
		aliases := []any{}
		for _, alias := range list(value, "Aliases") {
			if text, ok := alias.(string); ok && !(len(text) == 12 && strings.HasPrefix(d.ID, text)) {
				aliases = append(aliases, alias)
			}
		}
		endpoint["Aliases"] = aliases
		switch {
		case name == "bridge" && (mode == "default" || mode == "bridge" || mode == ""):
			// Docker connects the default network itself and allows no settings for it.
		case name == mode || (networkID != "" && networkID == mode):
			first[name] = endpoint
		default:
			rest[name] = endpoint
		}
	}
	return first, rest
}

// createBody is the request that creates the container again from another image.
func createBody(d details, old, next imageDetails, first map[string]object) ([]byte, error) {
	config := ownConfig(d, old.Config)
	labels := sub(config, "Labels")
	if _, ok := labels[composeImageLabel]; ok {
		labels[composeImageLabel] = composeImage(d, old, next)
	}
	config["HostConfig"] = keepVolumes(d)
	if len(first) > 0 {
		config["NetworkingConfig"] = object{"EndpointsConfig": first}
	}
	return json.Marshal(config)
}
