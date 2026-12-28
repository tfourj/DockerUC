package docker

import (
	"context"
	"errors"
	"fmt"
	"log"
	"math"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"slices"
	"strings"
	"time"
)

// oldSuffix marks a replaced container until the new one is known to work.
const oldSuffix = "-dockeruc-old"

var (
	// steadyTime is how long a container without a health check has to keep running.
	steadyTime = 10 * time.Second
	// healthTime limits the wait for a health check. A container still starting then is left alone.
	healthTime = 5 * time.Minute
	// selfTime is how long a new agent has to connect before the old one takes over again.
	selfTime     = 2 * time.Minute
	pollTime     = time.Second
	tagFormat    = regexp.MustCompile(`^\w[\w.-]{0,127}$`)
	digestFormat = regexp.MustCompile(`^sha256:[a-f0-9]{64}$`)
)

// Target names a service and the build it should run. Image has to be what the service uses already, so an update
// can never bring in another image. Tag is only set to change to another version of it.
type Target struct {
	Project string `json:"project"`
	Service string `json:"service"`
	Image   string `json:"image"`
	Digest  string `json:"digest"`
	Tag     string `json:"tag"`
}

// next is the image name after the update.
func (t Target) next() (string, error) {
	if t.Tag == "" {
		return t.Image, nil
	}
	repo, _, err := splitImage(t.Image)
	if err == nil && !tagFormat.MatchString(t.Tag) {
		err = errors.New("the tag is invalid")
	}
	return repo + ":" + t.Tag, err
}

// Outcome tells the server how an update ended.
type Outcome struct {
	Updated bool
	// RolledBack means the new build did not work and the old container runs again.
	RolledBack bool
}

// splitImage returns the repository and tag of an image name. Names with a digest have no tag to follow.
func splitImage(name string) (repo, tag string, err error) {
	if strings.Contains(name, "@") {
		return "", "", errors.New("the image is pinned to a digest")
	}
	if i := strings.LastIndex(name, ":"); i > strings.LastIndex(name, "/") {
		return name[:i], name[i+1:], nil
	}
	return name, "latest", nil
}

func (c *Client) inspect(ctx context.Context, id string) (d details, err error) {
	err = c.get(ctx, "/containers/"+url.PathEscape(id)+"/json", &d)
	return d, err
}

func (c *Client) inspectImage(ctx context.Context, name string) (img imageDetails, err error) {
	err = c.get(ctx, "/images/"+url.PathEscape(name)+"/json?manifests=1", &img)
	return img, err
}

func (c *Client) act(ctx context.Context, id, action string) error {
	return c.send(ctx, http.MethodPost, "/containers/"+url.PathEscape(id)+"/"+action, nil, nil)
}

// remove deletes a container. Its volumes always stay.
func (c *Client) remove(ctx context.Context, id string) error {
	err := c.send(ctx, http.MethodDelete, "/containers/"+url.PathEscape(id)+"?force=1&v=0", nil, nil)
	if errors.Is(err, errNotFound) {
		return nil
	}
	return err
}

func (c *Client) rename(ctx context.Context, id, name string) error {
	return c.act(ctx, id, "rename?name="+url.QueryEscape(name))
}

func (c *Client) tag(ctx context.Context, id, repo, tag string) error {
	query := url.Values{"repo": {repo}, "tag": {tag}}
	return c.send(ctx, http.MethodPost, "/images/"+url.PathEscape(id)+"/tag?"+query.Encode(), nil, nil)
}

// platform is set when the image was built for another platform than Docker's own, else empty.
func (c *Client) platform(ctx context.Context, img imageDetails) (string, error) {
	var version struct{ Os, Arch string }
	if err := c.get(ctx, "/version", &version); err != nil {
		return "", err
	}
	if img.Architecture == "" || (img.Os == version.Os && img.Architecture == version.Arch) {
		return "", nil
	}
	name := img.Os + "/" + img.Architecture
	if img.Variant != "" {
		name += "/" + img.Variant
	}
	return name, nil
}

// find returns the running containers of a service, after checking that each can be replaced.
func (c *Client) find(ctx context.Context, target Target) ([]details, error) {
	var all []container
	if err := c.get(ctx, "/containers/json?all=1", &all); err != nil {
		return nil, err
	}
	var found, others []details
	for _, ctr := range all {
		if strings.HasSuffix(name(ctr), oldSuffix) || strings.EqualFold(ctr.Labels["com.docker.compose.oneoff"], "true") {
			continue
		}
		d, err := c.inspect(ctx, ctr.ID)
		if errors.Is(err, errNotFound) {
			continue
		}
		if err != nil {
			return nil, err
		}
		project, service := owner(ctr)
		if project == target.Project && service == target.Service {
			found = append(found, d)
		} else {
			others = append(others, d)
		}
	}
	if len(found) == 0 {
		return nil, errors.New("the container does not exist any more")
	}
	for _, d := range found {
		if image := str(d.Config, "Image"); image != target.Image {
			return nil, fmt.Errorf("the container runs %s, not %s", image, target.Image)
		}
		if !d.State.Running {
			return nil, fmt.Errorf("%s is not running", d.name())
		}
		if err := d.checkSupported(); err != nil {
			return nil, err
		}
		if c.reachedThrough(d) {
			return nil, errors.New("the agent reaches Docker through this container")
		}
		if err := d.checkShared(others); err != nil {
			return nil, err
		}
	}
	return found, nil
}

// checkShared refuses a container whose network or processes others use, since they would lose them.
func (d details) checkShared(others []details) error {
	for _, other := range others {
		for _, key := range []string{"NetworkMode", "IpcMode", "PidMode"} {
			if mode := str(other.HostConfig, key); mode == "container:"+d.ID || mode == "container:"+d.name() {
				return fmt.Errorf("%s shares its network or processes, update both with Compose", other.name())
			}
		}
	}
	return nil
}

// reachedThrough reports whether DOCKER_HOST points at this container, for example a socket proxy.
func (c *Client) reachedThrough(d details) bool {
	u, err := url.Parse(c.host)
	if err != nil || u.Scheme == "unix" {
		return false
	}
	return d.isCalled(u.Hostname())
}

// isCalled reports whether other containers reach this one under a host name or address.
func (d details) isCalled(host string) bool {
	names := []string{d.name(), d.label("com.docker.compose.service"), str(d.Config, "Hostname")}
	for _, endpoint := range d.NetworkSettings.Networks {
		names = append(names, str(endpoint, "IPAddress"))
		for _, alias := range list(endpoint, "Aliases") {
			if text, ok := alias.(string); ok {
				names = append(names, text)
			}
		}
	}
	return slices.Contains(names, host)
}

// restoreTag points the tag at the image a container runs. Compose would otherwise start the build that just failed.
func (c *Client) restoreTag(ctx context.Context, d details) {
	repo, tag, err := splitImage(str(d.Config, "Image"))
	if err == nil {
		err = c.tag(context.WithoutCancel(ctx), d.Image, repo, tag)
	}
	if err != nil {
		log.Printf("could not restore the tag of %s: %v", d.name(), err)
	}
}

// fetch pulls one exact build and points the tag at it. platform is set when it is not Docker's own.
func (c *Client) fetch(ctx context.Context, name, digest string, old imageDetails) (
	img imageDetails, platform string, err error) {
	if !digestFormat.MatchString(digest) {
		return img, "", errors.New("the digest is invalid")
	}
	repo, tag, err := splitImage(name)
	if err != nil {
		return img, "", err
	}
	if platform, err = c.platform(ctx, old); err != nil {
		return img, "", err
	}
	exact := repo + "@" + digest
	if err := c.pull(ctx, exact, platform); err != nil {
		return img, "", fmt.Errorf("could not pull the image: %w", err)
	}
	if img, err = c.inspectImage(ctx, exact); err != nil {
		return img, "", fmt.Errorf("could not read the new image: %w", err)
	}
	if err := c.tag(ctx, img.ID, repo, tag); err != nil {
		return img, "", fmt.Errorf("could not tag the new image: %w", err)
	}
	return img, platform, nil
}

// Update pulls one exact build of the image a service already uses and replaces the service's containers with it.
// When the new container does not come up, the old one is put back. For another version, the tag in the compose file
// is changed first and put back likewise.
func (c *Client) Update(ctx context.Context, target Target) (outcome Outcome, err error) {
	next, err := target.next()
	if err != nil {
		return Outcome{}, err
	}
	done, err := c.engage(Scope{target.Project, target.Service})
	if err != nil {
		return Outcome{}, err
	}
	defer done()
	found, err := c.find(ctx, target)
	if err != nil {
		return Outcome{}, err
	}
	oldImages := map[string]imageDetails{}
	for _, d := range found {
		oldImages[d.Image], err = c.inspectImage(ctx, d.Image)
		if errors.Is(err, errNotFound) {
			// Without it the owner's settings cannot be told from the image's defaults.
			return Outcome{}, errors.New("the image it runs was deleted, create the container again once by hand")
		}
		if err != nil {
			return Outcome{}, fmt.Errorf("could not read the current image: %w", err)
		}
	}
	if next != target.Image {
		if _, err := c.changeCompose(ctx, found[0], target.Image, next, true); err != nil {
			return Outcome{}, err
		}
	}
	log.Printf("updating %s to %s %s", found[0].name(), next, target.Digest)
	img, platform, err := c.fetch(ctx, next, target.Digest, oldImages[found[0].Image])
	if err != nil {
		return Outcome{}, err
	}
	if next != target.Image {
		changed, err := c.changeCompose(ctx, found[0], target.Image, next, false)
		if err != nil {
			return Outcome{}, err
		}
		defer func() {
			if changed && !outcome.Updated {
				c.undoCompose(ctx, found[0], next, target.Image)
			}
		}()
	}

	for _, d := range found {
		if d.Image == img.ID && next == target.Image {
			continue
		}
		if err := c.replace(ctx, d.withImage(next), oldImages[d.Image], img, platform); err != nil {
			if !outcome.Updated && next == target.Image {
				c.restoreTag(ctx, d)
			}
			var failed rolledBackError
			outcome.RolledBack = errors.As(err, &failed)
			return outcome, err
		}
		outcome.Updated = true
	}
	return outcome, nil
}

// undoCompose puts the old version back into the compose file after its container was put back.
func (c *Client) undoCompose(ctx context.Context, d details, from, to string) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), time.Minute)
	defer cancel()
	if _, err := c.changeCompose(ctx, d, from, to, false); err != nil {
		log.Printf("the old version of %s runs again, but the compose file still has the new one: %v", d.name(), err)
	}
}

// rolledBackError is why a new container was given up. The old one runs again.
type rolledBackError struct{ reason error }

func (e rolledBackError) Error() string {
	return "the new version did not work, the old one runs again: " + e.reason.Error()
}

// macOf reports whether a network hands out addresses on the real network, where a MAC address can be a choice.
func (c *Client) macOf(ctx context.Context) func(string) bool {
	return func(network string) bool {
		var info struct{ Driver string }
		err := c.get(ctx, "/networks/"+url.PathEscape(network), &info)
		return err == nil && info.Driver == "macvlan"
	}
}

func (c *Client) create(ctx context.Context, d details, old, next imageDetails, platform string) (string, error) {
	first, rest := endpoints(d, c.macOf(ctx))
	body, err := createBody(d, old, next, first)
	if err != nil {
		return "", err
	}
	query := url.Values{"name": {d.name()}}
	if platform != "" {
		query.Set("platform", platform)
	}
	var created struct {
		ID string `json:"Id"`
	}
	if err := c.send(ctx, http.MethodPost, "/containers/create?"+query.Encode(), body, &created); err != nil {
		return "", err
	}
	for network, endpoint := range rest {
		request := object{"Container": created.ID, "EndpointConfig": endpoint}
		if err := c.sendJSON(ctx, "/networks/"+url.PathEscape(network)+"/connect", request, nil); err != nil {
			return created.ID, fmt.Errorf("could not connect network %s: %w", network, err)
		}
	}
	return created.ID, nil
}

// replace swaps one container. The new one is created before the old one stops, to keep the interruption short.
func (c *Client) replace(ctx context.Context, d details, old, next imageDetails, platform string) error {
	selfID, err := c.self(ctx)
	if err != nil {
		return err
	}
	self := d.ID == selfID
	// Reports wait while the name moves, so none lacks the service.
	c.swapping.Lock()
	if err := c.rename(ctx, d.ID, d.name()+oldSuffix); err != nil {
		c.swapping.Unlock()
		return err
	}
	id, err := c.create(ctx, d, old, next, platform)
	c.swapping.Unlock()
	if err == nil && !self {
		err = c.act(ctx, d.ID, "stop")
	}
	if err == nil {
		err = c.act(ctx, id, "start")
	}
	if err == nil && self {
		log.Print("started the new agent, waiting for it to take over")
		return c.awaitTakeover(ctx, d, id)
	}
	if err == nil {
		err = c.settle(ctx, id)
	}
	if err != nil {
		return c.rollBack(ctx, d, id, err)
	}
	if err := c.remove(ctx, d.ID); err != nil {
		log.Printf("could not remove the old container of %s: %v", d.name(), err)
	}
	return nil
}

// settle waits until a started container is healthy, or keeps running when it has no health check.
func (c *Client) settle(ctx context.Context, id string) error {
	started := time.Now()
	for {
		d, err := c.inspect(ctx, id)
		if err != nil {
			return err
		}
		health := ""
		if d.State.Health != nil && d.State.Health.Status != "none" {
			health = d.State.Health.Status
		}
		age := time.Since(started)
		switch {
		case !d.State.Running || d.State.Restarting || d.RestartCount > 0:
			return fmt.Errorf("it stopped with exit code %d", d.State.ExitCode)
		case health == "unhealthy":
			return errors.New("its health check failed")
		case health == "healthy", health == "" && age >= steadyTime, age >= healthTime:
			return nil
		}
		if err := wait(ctx, pollTime); err != nil {
			return err
		}
	}
}

func wait(ctx context.Context, d time.Duration) error {
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-time.After(d):
		return nil
	}
}

// rollBack removes the new container, if there is one, and starts the old one under its name again.
func (c *Client) rollBack(ctx context.Context, d details, newID string, reason error) error {
	// The update may have failed because its time ran out.
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Minute)
	defer cancel()
	log.Printf("update of %s failed, restoring the old container: %v", d.name(), reason)
	c.swapping.Lock()
	defer c.swapping.Unlock()
	if newID != "" {
		if err := c.remove(ctx, newID); err != nil {
			return fmt.Errorf("%w. The new container could not be removed: %v", reason, err)
		}
	}
	if err := c.rename(ctx, d.ID, d.name()); err != nil {
		return fmt.Errorf("%w. The old container is now called %s: %v", reason, d.name()+oldSuffix, err)
	}
	if err := c.act(ctx, d.ID, "start"); err != nil {
		return fmt.Errorf("%w. The old container could not be started: %v", reason, err)
	}
	return rolledBackError{reason}
}

// awaitTakeover runs in the replaced agent. The new agent removes this container once it is connected, which ends
// this process. If that does not happen, the new agent is given up.
func (c *Client) awaitTakeover(ctx context.Context, d details, newID string) error {
	if err := wait(ctx, selfTime); err != nil {
		return c.rollBack(ctx, d, newID, err)
	}
	return c.rollBack(ctx, d, newID, errors.New("the new agent did not connect"))
}

// startedAt is when this process started, close to when its container did.
var startedAt = time.Now()

// self returns the id of the container this agent runs in, empty when it runs outside of Docker. Files like
// /etc/hostname are no help, since containers that share a network share them too. So it looks for containers with
// this process's command. While an agent replaces itself there are two, told apart by when they started.
func (c *Client) self(ctx context.Context) (string, error) {
	if c.selfID != nil {
		return *c.selfID, nil
	}
	var all []container
	if err := c.get(ctx, "/containers/json", &all); err != nil {
		return "", err
	}
	id, closest := "", time.Duration(math.MaxInt64)
	for _, ctr := range all {
		d, err := c.inspect(ctx, ctr.ID)
		if errors.Is(err, errNotFound) {
			continue
		}
		if err != nil {
			return "", err
		}
		if !slices.Equal(append([]string{d.Path}, d.Args...), os.Args) {
			continue
		}
		if distance := d.State.StartedAt.Sub(startedAt).Abs(); distance < closest {
			id, closest = d.ID, distance
		}
	}
	c.selfID = &id
	return id, nil
}

// Recover finishes updates that were interrupted, for example by a restart of the machine. It also removes the agent
// that this one replaced, so it runs once this agent is connected.
func (c *Client) Recover(ctx context.Context) error {
	return errors.Join(c.recoverUpdates(ctx), c.recoverStopped(ctx))
}

func (c *Client) recoverUpdates(ctx context.Context) error {
	var all []container
	if err := c.get(ctx, "/containers/json?all=1", &all); err != nil {
		return err
	}
	selfID, err := c.self(ctx)
	if err != nil {
		return err
	}
	byName := map[string]container{}
	for _, ctr := range all {
		byName[name(ctr)] = ctr
	}
	for _, old := range all {
		original, marked := strings.CutSuffix(name(old), oldSuffix)
		if !marked {
			continue
		}
		d, err := c.inspect(ctx, old.ID)
		if err != nil {
			return err
		}
		d.Name = original
		current, replaced := byName[original]
		undo := func() {}
		if replaced {
			// An interrupted change of the version left the new one in the compose file.
			next, err := c.inspect(ctx, current.ID)
			if err != nil {
				return err
			}
			if from, to := str(next.Config, "Image"), str(d.Config, "Image"); from != to && sameRepository(from, to) {
				undo = func() { c.undoCompose(ctx, d, from, to) }
			}
		}
		if old.ID == selfID {
			// This agent was replaced and restarted before the new one took over.
			go func() {
				log.Print(c.awaitTakeover(context.WithoutCancel(ctx), d, current.ID))
				undo()
			}()
			continue
		}
		if replaced && current.State == "running" {
			log.Printf("removing the replaced container of %s", original)
			if err := c.remove(ctx, old.ID); err != nil {
				return err
			}
			continue
		}
		log.Print(c.rollBack(ctx, d, current.ID, errors.New("the update was interrupted")))
		undo()
	}
	return nil
}
