package docker

import (
	"context"
	"errors"
	"net/url"
	"sort"
	"strings"
)

// Inventory is what the agent reports. Keep in sync with inventorySchema in src/shared/images.ts.
type Inventory struct {
	DockerVersion string `json:"dockerVersion"`
	Error         string `json:"error"`
	Items         []Item `json:"items"`
}

// Item is a Compose service, or a container started without Compose.
type Item struct {
	Project string `json:"project"`
	Service string `json:"service"`
	// ResourceName is what the resource is called in Coolify, which uses random ids for projects.
	ResourceName string            `json:"resourceName,omitempty"`
	Container    string            `json:"container"`
	Replicas     int               `json:"replicas"`
	State        string            `json:"state"`
	Image        string            `json:"image"`
	ImageID      string            `json:"imageId"`
	Digests      []string          `json:"digests"`
	Labels       map[string]string `json:"labels"`
	Env          map[string]string `json:"env"`
	CreatedAt    string            `json:"createdAt"`
}

const (
	maxItems   = 5000
	maxDigests = 32
	maxVersion = 32
)

type container struct {
	ID      string `json:"Id"`
	Names   []string
	Image   string
	ImageID string
	State   string
	Labels  map[string]string
}

type image struct {
	RepoDigests []string
	Created     string
	Config      struct {
		Labels map[string]string
		Env    []string
	}
}

// Labels sent to the server. Others can hold anything, so they stay here.
var imageLabels = []string{
	"org.opencontainers.image.version",
	"org.opencontainers.image.ref.name",
	"org.opencontainers.image.source",
	"org.opencontainers.image.revision",
}

func cut(value string, limit int) string {
	if len(value) > limit {
		return value[:limit]
	}
	return value
}

// owner is the Compose project and service of a container, or its Swarm stack and service. Containers without
// either have only their name.
func owner(c container) (project, service string) {
	if service := c.Labels["com.docker.compose.service"]; service != "" {
		return c.Labels["com.docker.compose.project"], service
	}
	if service := c.Labels["com.docker.swarm.service.name"]; service != "" {
		stack := c.Labels["com.docker.stack.namespace"]
		return stack, strings.TrimPrefix(service, stack+"_")
	}
	return "", name(c)
}

func name(c container) string {
	if len(c.Names) == 0 {
		return cut(c.ID, 12)
	}
	return strings.TrimPrefix(c.Names[0], "/")
}

// repository is an image name without its tag, digest and Docker Hub prefixes.
func repository(name string) string {
	name, _, _ = strings.Cut(name, "@")
	if i := strings.LastIndex(name, ":"); i > strings.LastIndex(name, "/") {
		name = name[:i]
	}
	return strings.TrimPrefix(strings.TrimPrefix(name, "docker.io/"), "library/")
}

// pickDigests prefers the digests from the repository in the compose file. An image can have several, for
// example when the same build was tagged for two registries.
func pickDigests(name string, repoDigests []string) []string {
	same, all := []string{}, []string{}
	for _, value := range repoDigests {
		repo, digest, ok := strings.Cut(value, "@")
		if !ok || len(all) >= maxDigests {
			continue
		}
		all = append(all, digest)
		if repository(repo) == repository(name) {
			same = append(same, digest)
		}
	}
	if len(same) > 0 {
		return same
	}
	return all
}

// builtHere reports whether Compose built the image for this project. Such images can have a digest too, but no
// registry knows them.
func builtHere(project string, img image) bool {
	return project != "" && img.Config.Labels["com.docker.compose.project"] == project
}

// versionEnv keeps variables like NGINX_VERSION, which state the version of many official images. They come from
// the image, never from the container, whose environment can hold secrets.
func versionEnv(env []string) map[string]string {
	out := map[string]string{}
	for _, line := range env {
		key, value, ok := strings.Cut(line, "=")
		if ok && strings.HasSuffix(key, "_VERSION") && len(key) <= 100 && len(out) < maxVersion {
			out[key] = cut(value, 200)
		}
	}
	return out
}

func versionLabels(labels map[string]string) map[string]string {
	out := map[string]string{}
	for _, key := range imageLabels {
		if value := labels[key]; value != "" {
			out[key] = cut(value, 500)
		}
	}
	return out
}

// imageName is the image as written in the compose file. The container list shows only an id once the tag moved.
func (c *Client) imageName(ctx context.Context, ctr container) (string, error) {
	if name, ok := c.names[ctr.ID]; ok {
		return name, nil
	}
	var details struct{ Config struct{ Image string } }
	if err := c.get(ctx, "/containers/"+url.PathEscape(ctr.ID)+"/json", &details); err != nil {
		return "", err
	}
	c.names[ctr.ID] = details.Config.Image
	return details.Config.Image, nil
}

// Inventory lists the services on this machine and the images their containers run. A container keeps the image it
// was started with, even when its tag was pulled again since.
func (c *Client) Inventory(ctx context.Context) Inventory {
	inv, err := c.collect(ctx)
	if err != nil {
		return Inventory{Error: cut(err.Error(), 500), Items: []Item{}}
	}
	return inv
}

// withoutTrials leaves out helper containers, and new containers that are not known to work yet. Until then the old one, which is put back
// if they do not, stands for the service.
func withoutTrials(all []container) []container {
	replaced := map[string]bool{}
	for _, ctr := range all {
		if original, old := strings.CutSuffix(name(ctr), oldSuffix); old {
			replaced[original] = true
		}
	}
	kept := []container{}
	for _, ctr := range all {
		if ctr.Labels[helperLabel] != "" {
			continue
		}
		original, old := strings.CutSuffix(name(ctr), oldSuffix)
		if old {
			ctr.Names, ctr.State = []string{original}, "running"
		} else if replaced[original] {
			continue
		}
		kept = append(kept, ctr)
	}
	return kept
}

func (c *Client) collect(ctx context.Context) (Inventory, error) {
	c.swapping.RLock()
	defer c.swapping.RUnlock()
	var version struct{ Version string }
	if err := c.get(ctx, "/version", &version); err != nil {
		return Inventory{}, err
	}
	var containers []container
	if err := c.get(ctx, "/containers/json?all=1", &containers); err != nil {
		return Inventory{}, err
	}
	containers = withoutTrials(containers)
	names := map[string]string{}
	images := map[string]image{}
	services := map[[2]string]*Item{}
	for _, ctr := range containers {
		if strings.EqualFold(ctr.Labels["com.docker.compose.oneoff"], "true") {
			continue
		}
		imageName, err := c.imageName(ctx, ctr)
		if errors.Is(err, errNotFound) {
			continue // removed since the list was read
		}
		if err != nil {
			return Inventory{}, err
		}
		names[ctr.ID] = imageName

		project, service := owner(ctr)
		key := [2]string{project, service}
		item := services[key]
		replicas := 1
		if item != nil {
			replicas = item.Replicas + 1
			// The first container stands for the service, unless only a later one runs.
			if item.State == "running" || ctr.State != "running" {
				item.Replicas = replicas
				continue
			}
		}
		img, ok := images[ctr.ImageID]
		if !ok {
			// A container can outlive its image after a forced removal. It is still listed, without a digest.
			err := c.get(ctx, "/images/"+url.PathEscape(ctr.ImageID)+"/json", &img)
			if err != nil && !errors.Is(err, errNotFound) {
				return Inventory{}, err
			}
			images[ctr.ImageID] = img
		}
		digests := pickDigests(imageName, img.RepoDigests)
		if builtHere(project, img) {
			digests = []string{}
		}
		services[key] = &Item{
			Project:      cut(project, 255),
			Service:      cut(service, 255),
			ResourceName: cut(ctr.Labels["coolify.resourceName"], 255),
			Container:    cut(name(ctr), 255),
			Replicas:     replicas,
			State:        cut(ctr.State, 32),
			Image:        cut(imageName, 512),
			ImageID:      ctr.ImageID,
			Digests:      digests,
			Labels:       versionLabels(img.Config.Labels),
			Env:          versionEnv(img.Config.Env),
			CreatedAt:    cut(img.Created, 64),
		}
	}
	c.names = names

	items := make([]Item, 0, len(services))
	for _, item := range services {
		items = append(items, *item)
	}
	sort.Slice(items, func(i, j int) bool {
		if items[i].Project != items[j].Project {
			return items[i].Project < items[j].Project
		}
		return items[i].Service < items[j].Service
	})
	return Inventory{DockerVersion: cut(version.Version, 64), Items: items[:min(len(items), maxItems)]}, nil
}
