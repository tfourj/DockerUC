# Configuration

## Setup

1. Open `BASE_URL` and create your account. It is the only account; registration closes afterwards.
2. In **Servers**, add each machine that runs Docker and install the agent on it (see [Agents](#agents)).
3. In **Images**, check what is outdated.
4. In **Channels**, add a channel and press **Test**.

## Environment variables

| Variable             | Default                 | Description                                                      |
| -------------------- | ----------------------- | ---------------------------------------------------------------- |
| `PORT`               | `4322`                  | Port the app listens on                                          |
| `BASE_URL`           | `http://localhost:PORT` | Public URL, used for login cookies and agent install commands    |
| `BETTER_AUTH_SECRET` | generated               | Session signing secret, at least 32 characters                   |
| `ENCRYPTION_SECRET`  | generated               | Key for encrypting stored credentials and backups                |
| `TRUST_PROXY`        | `true`                  | Set to `false` without a reverse proxy, or IPs can be faked      |
| `TZ`                 | `UTC`                   | Default timezone for `{time}` in notifications                   |
| `LOG_LEVEL`          | `info`                  | `debug`, `info`, `warn` or `error`, unless set in the settings   |
| `LOG_BUFFER_SIZE`    | `5000`                  | Recent log lines kept in memory for the **Logs** page            |

**Log level** in **Settings → General** overrides `LOG_LEVEL` without a restart. With **Debug**, **Logs** also lists each
image that was checked and each notification that was sent.

Missing secrets are generated into `/data/secrets.json`. All data lives in the `/data` volume; back it up as a whole.
Without the encryption secret, stored credentials and backups cannot be decrypted and agents must be paired again.

## Agents

The agent runs on Linux (amd64, arm64 or armv7). It connects out to `BASE_URL`, so the server needs no open port.
**Install agent** shows both ways to run it, with a token that works once and expires after 15 minutes.

### Docker Compose

Save the shown file as `compose.yaml` and run `docker compose up -d`. The token can stay in the file, it is not used
again once paired. Update the agent like any other container, with `docker compose pull && docker compose up -d`, or
let it update itself (see [Update containers](#update-containers)).

### Binary

Run the shown command as root on a machine with systemd:

```bash
curl -fsSL https://raw.githubusercontent.com/tfourj/DockerUC/main/agent/install.sh | sh -s -- --server https://dockeruc.example.com --token <token>
```

Without a root shell use `| sudo sh -s -- ...`. New agents update automatically when a release comes out (turn off
**Automatic agent updates** in the server menu to opt out).

```bash
dockeruc-agent status              # pairing and version
dockeruc-agent allow-updates on    # let DockerUC update containers, then restart the service
dockeruc-agent allow-backups on    # let DockerUC back up and restore their data, likewise
dockeruc-agent allow-backup-paths /srv/web    # folders scripts may add to backups, likewise
journalctl -u dockeruc-agent -f    # logs
curl -fsSL https://raw.githubusercontent.com/tfourj/DockerUC/main/agent/uninstall.sh | sh    # remove
```

If you unpair an offline agent, run `dockeruc-agent reset --confirm` on the server before pairing it again.

### What the agent can access

The agent only sends read requests to Docker unless you allow [container updates](#update-containers) or
[backups](#backups) on its machine. Updates let it install another build or version of an image a container already
uses, change that version in the compose file, and start, stop and restart containers. Backups let it copy and replace
the data of containers. It cannot start other images or run commands. It reports container, project and image names,
digests, image labels, version variables and the names of Coolify resources, never other environment variables.

Access to `docker.sock` still means full control of Docker, and mounting it with `:ro` does not limit that. To
restrict it, put a socket proxy that allows `containers`, `images`, `info` and `version` in front and point the agent
at it. Container updates also need `networks` and `POST` requests, backups `volumes` too.

```yaml
environment:
  DOCKER_HOST: tcp://socket-proxy:2375
```

### Encryption

The token contains the public key of your DockerUC server. The agent connects only to a server that proves it holds
that key, both sides sign the handshake, and everything after it is encrypted with AES-256-GCM. This does not depend
on HTTPS, so agents can use a plain HTTP address on your network. The browser login does depend on it: use HTTPS when
DockerUC is reachable from outside.

## Images

DockerUC asks the registries itself, every 6 hours by default, so the servers need no registry access for checks.
Images used by several servers are checked once. **Images** shows when that was and when the next check starts.
**Checks** shows which images were checked, failed or are left out, and the results of the last 30 runs.

**Images** shows a box for each server, which opens its services, those with an update first. A search or status
looks through all servers.

Coolify gives its projects random ids. With agent 0.3.1 or newer, DockerUC shows the names of the resources instead,
in messages too. Turn off **Coolify names** in **Settings → General** to see the ids. Patterns to exclude projects
always use the ids.

| Status       | Meaning                                                              |
| ------------ | -------------------------------------------------------------------- |
| Update       | The tag in use points at a newer build                               |
| Suggestion   | The tag in use is up to date, but a newer version tag exists         |
| Waiting      | A newer version exists, but is not old enough yet                    |
| Pre-release  | A tag like `latest` points at a release candidate or beta            |
| Up to date   | The newest build of the newest allowed version                       |
| Skipped      | Only the skipped version is newer                                    |
| Ignored      | Updates are ignored                                                  |
| Pinned       | Set by digest only. Write `name:tag@sha256:...` to get updates       |
| Local build  | Built on the server, not pulled from a registry                      |
| Check failed | Several checks in a row failed, hover the status to see why          |

Newer versions are searched among tags of the same form, so `16.4-alpine` is compared with `17.0-alpine` and not with
`17.0`. **Update suggestions shown** in **Settings → General** limits them to the same major or minor version, or
turns them off. The image menu changes it for one service. Tags without a version, like `latest`, are followed by
digest; their version is read from the image, or from a version tag with the same digest.

Some images state no version, for example development builds behind `latest`. They show their tag. Turn on **Show
digests** in **Settings → General** to see the short digest instead, or **Show digest** in the image menu for one
service.

Newer version tags are only suggestions: they do not count as updates and are never installed automatically.
`postgres:18.4-alpine` stays up to date while `18.7-alpine` and `19.0-alpine` are listed next to it, and each can be
skipped. Use a tag that moves, like `18-alpine`, to get minor versions as updates. Suggestions are sent as **Version
suggestion**, which each channel can turn off.

**Minimum age** in **Settings → General** (1 day by default) holds back an update until it is that old, in minutes,
hours or days. The image menu changes it for one service. For moving tags like `latest`, the age counts from when
DockerUC saw the tag move. **Dashboard** shows how many services wait for an update.

Each release waits on its own. When the newest one is too young, the newest one before it that is old enough is offered
and installed, so images with frequent releases still get updates. For a moving tag, DockerUC remembers the builds it
saw and leaves out:

- builds the tag stayed on for less than half of the minimum age, as broken or malicious ones are usually replaced soon
- builds the registry deleted, and those the tag went back from

An image that is rebuilt more often than that, for example daily with a minimum age of 7 days, still waits until a build
stays long enough. Use a shorter minimum age for it, and check for updates several times within half of it.

Services with settings of their own have a blue icon, hover it to see them. **Changed settings** in the status filter
lists them, and **Reset settings** in the image menu brings back the defaults.

Pre-releases such as `1.29.0-rc.0` are not reported unless you turn on **Include pre-releases** in the image menu or
already run one. DockerUC cannot stop `docker compose pull` from fetching a pre-release behind `latest`; use a version
tag like `1.28.4` for images where that happens.

Changes made in the image menu apply to that service on that server only.

### Groups

Services in a group share their settings: automatic updates, backup before updates, update suggestions, minimum age,
pre-releases, digests and ignored updates. Add a group in **Settings → Groups** and pick its services, from any
server. A service is in one group at most; **Group** in the image menu changes it.

Changing one of these settings in the image menu of a service in a group changes it for the whole group. Skipping an
update still counts for that service only. A service that leaves its group gets the settings back it had before.

### Update containers

DockerUC can install new builds of the tag a container already uses, for example when `latest` or `16-alpine` moves.
Newer version tags such as `1.27` to `1.29` are only installed [by hand](#change-the-version).

This is off until you allow it on each machine:

- **Docker Compose:** set `DOCKERUC_ALLOW_UPDATES: "true"` in the agent's environment and run `docker compose up -d`.
- **Binary:** run `dockeruc-agent allow-updates on` and `systemctl restart dockeruc-agent`.

**Allow container updates** in the install dialog does this for new agents. Then use **Update now** in an image menu, or
turn on **Update containers automatically** under **Edit** in the server menu. **Auto-update** in the image menu
overrides that for one service, for example to keep a database out. Automatic updates wait for the minimum age and
leave out ignored, skipped and stopped services. Each server updates one service at a time. The others show **Queued**,
with the reason on hover. **Auto-update** in **Servers** shows where they are on.
While anything is running, an indicator in the corner of every page lists it with a click.

The agent pulls the exact build DockerUC checked and replaces the container with the same settings, networks and
volumes. If the new container stops within 10 seconds or its health check fails, the old one is started again, you get
a **Container update failed** notification, and that build is not tried again automatically. Data the new version
already changed in a volume is not restored, so turn on [backups](#backups).

Images are pulled without the sign-ins from **Settings → Registries**, so private images cannot be updated this way.
Containers started with `--rm`, Swarm services and containers whose network another container shares are refused. Old
images stay on disk until you run `docker image prune`.

**DockerUC and its agent** update the same way: run an agent on the machine that hosts DockerUC, and both appear in
**Images** as `dockeruc` and `dockeruc-agent`. DockerUC is unavailable for a few seconds meanwhile. A new agent that
does not connect within 2 minutes is replaced by the old one. The image of the agent is also checked as soon as a new
agent release is found, and by **Check agent release** in **Settings → General**.

An agent that needs a newer DockerUC is not updated before it, also not by hand, and shows **Update DockerUC first**.
With automatic updates, DockerUC is installed first once it is old enough, and its agents follow.

### Change the version

Where container updates are allowed, the image menu has **Update to** for the newest version of the same major version
and for a new major one. Automatic updates never do this. It needs agent 0.3.0 or newer.

The agent changes the tag in the compose file and replaces the container. If the new version does not start, both are
put back. Nothing is changed when the file sets the version with a variable such as `${TAG}`, shares the image between
services or is not on the machine; change the version by hand then. Services that belong together, such as a server
and its worker, are updated one by one.

The next `docker compose up` creates the container once more, since its settings changed. Restoring a
[backup](#backups) from before the update also brings back the old version in the compose file.

### Start, stop and restart

Where container updates are allowed, the image menu also has **Start**, **Stop** and **Restart**. They apply to all
containers of the service. This needs agent 0.3.0 or newer.

### Exclude images

**Edit** in the server menu lists containers and images DockerUC leaves out on that server, one pattern per line. `*`
matches any text, so `coolify-*` covers `coolify-db` and `ghcr.io/owner/*` every image of an owner. An image without a
tag covers all its tags. **Exclude** in an image menu adds a pattern for you, and **Exclude Coolify** adds the containers
Coolify runs and updates itself. Apps deployed with Coolify stay listed.

## Backups

DockerUC can save a Compose project to an S3 storage every day and before it updates one of its services, and restore it
later. **Backups** has a tab for each kind, and one for those made by hand.

1. Add the storage in **Settings → Backups**. Your servers upload directly, so they must reach the endpoint too.
2. Allow it on each machine: set `DOCKERUC_ALLOW_BACKUPS: "true"` in the agent's environment, or run
   `dockeruc-agent allow-backups on` and restart the service. **Allow backups** in the install dialog does it for new
   agents. This needs agent 0.3.0 or newer.
3. For daily backups, press **Add daily backup** in **Backups** and choose projects, see [below](#daily-backups).
4. For updates, turn on **Back up before updates** under **Edit** in the server menu. **Back up first** in the image menu overrides
   it for one service.

The dots in **Servers** show whether updates and backups are allowed on a machine.

The status is **Backing up** until the update starts. If the backup before an update fails, nothing is updated. **Back up now** under **By hand** makes one at any time.

By default containers keep running during a backup. SQLite databases are then copied with SQLite itself and checked, so
they are safe to restore. This needs agent 0.4.0 or newer, and free space on the machine for the copies. A database
that could not be copied this way is saved as it is and named under **Partly saved**.

Other files are copied while they change, and a database like PostgreSQL may not start from such a copy. Use **Stop
containers during the backup** for those; they start again as soon as the upload is done, before the update.

A backup holds the Docker volumes of all containers in the project, and the versions they ran. Folders such as
`./data` are only included with **Include mounted folders**. Read-only mounts, network volumes and system paths are
left out. **Partly saved** means something was left out, hover it to see what.

The compose files and the `.env` next to them are always included, also for projects without data, which show
**Compose only**. The paper icon shows the compose files with passwords and other values hidden, and never the content
of `.env`. The originals can only be [read on the machine](#read-a-saved-file) that runs DockerUC. A restore does
not write them back, except for the version of an image. This needs agent 0.3.2 or newer.

The folder icon shows the names and sizes of all saved files, folder by folder. Their content is never shown. This needs
agent 0.4.0 or newer when the backup is made.

**Verify** downloads a backup to DockerUC and checks that every part is there, unchanged and can be decrypted. It needs
no agent and changes nothing. A damaged backup is also sent as **Backup or restore failed**.

**Restore** downloads and checks the backup next to the current data first, which needs as much free space again. Only
then the containers stop, the data is replaced and the earlier versions start. Before you confirm, it lists the version
of each service now and after the restore. The newer version is not installed again automatically. The project must still exist on the server with the same images in its compose file.

Backups are encrypted with AES-256-GCM and a key made from `ENCRYPTION_SECRET` for each one before they leave the
server, so keep that secret somewhere else too. Agents only get temporary links, never the storage credentials. Of
DockerUC itself only the compose files are saved; save its `/data` volume another way. Older backups made before updates are deleted, those made by hand stay.

### Daily backups

Each project has its own time, in the timezone from **Settings → General** or else `TZ`, and its own numbers of backups
to keep:

| Backups to keep | Default | Keeps                                   |
| --------------- | ------- | --------------------------------------- |
| Latest          | 5       | The newest, also from the same day      |
| Daily           | 30      | The newest of each day                  |
| Weekly          | 8       | The newest of each week, from Monday    |
| Monthly         | 5       | The newest of each month                |

**Daily** lists each project once, with its newest backup. Click it to see all of them.

A backup stays as long as one rule keeps it. Days, weeks and months without a backup do not count. New numbers apply after
the next backup of the project.

A server makes one backup at a time. When it is busy or offline, a backup starts as soon as it can, and after 6 hours of
waiting **Backup or restore failed** is sent once. Removing the schedule or the server keeps its backups.

## Scripts

A script changes what happens around the updates and backups of a project, for example to stop another container, restart
the rest of the project after its database was updated, or save more files. Add one in **Scripts**:

```json
{
  "on": "update",
  "services": ["db"],
  "before": [{ "stop": "worker" }],
  "after": [{ "wait": 10 }, { "restart": "@others" }],
  "failed": [{ "notify": "{service} on {server} was not updated: {error}" }]
}
```

The editor shows in words what a script does and what is wrong with it. **Format** there lists all fields, steps and
variables. A script can stop, start and restart containers, wait and send messages, but not run commands.

**Generate prompt** writes a prompt for any AI chat with the format and the containers, volumes and folders of the server.
Add what you want, copy it, and paste the answer into the script. DockerUC sends it nowhere, and passwords and
environment values are not in it.

- If a step in `before` fails, the update or backup does not happen.
- Containers that `before` stopped are started again at the end, also after a failure or a restart of DockerUC.
- A step that fails later sends **Script failed**. Steps with `notify` send **Message of a script**.
  Turn both on in the channels you already have.
- One script runs at a time on a server. Other updates and backups there wait.

Steps that stop, start or restart need [container updates](#update-containers) to be allowed on the machine.

### Choose files

Scripts with `"on": "backup"` can leave out files with `exclude` and save more folders with `include`. This needs agent
0.4.0 or newer. A restore replaces whole volumes and folders, so files left out of them are gone after it.

Allow the folders for `include` on the machine first, since a restore also writes to them:

- **Docker Compose:** set `DOCKERUC_BACKUP_PATHS: "/srv/web,/opt/certs"` in the agent's environment.
- **Binary:** run `dockeruc-agent allow-backup-paths /srv/web /opt/certs` and `systemctl restart dockeruc-agent`. Each run
  replaces the list, and `off` clears it.

System folders such as `/etc` are always refused. The **Folders** dot in **Servers** shows the allowed
ones.

## Private registries

Add the host with a username and access token in **Settings → Registries**. Use `docker.io` for Docker Hub, where a
sign-in also raises the rate limit. Read access is enough. **Test** tries the sign-in before you save it.

## Notifications

Templates are set in **Settings → Templates** and can be overridden per channel. Variables:

`{event}` `{title}` `{message}` `{server}` `{project}` `{service}` `{image}` `{current}` `{latest}` `{updates}`
`{count}` `{version}` `{error}` `{time}`

The preset menu fills every template at once: Default, Minimalistic, Detailed, Simplified, and an icon version of
each.

**Preview** shows a template filled in with an example event. A line whose variables are all empty for an event is
left out. Channels can be limited to some servers.

Each update is sent once, also after a restart or when a service was gone for a while. New updates wait until none was
found for 5 minutes, 15 at most, and are then sent as one message for all servers. Those installed meanwhile are left
out. Turn off **Group updates in one notification** in **Settings → General** to get one for each image.

The same update installed on several servers, and agents that connect, disconnect or update together, also share one
message. An agent that runs as a container reports its update as **Image updated**; **Agent updated** is only sent to
channels without that event.

A failed image check is repeated after 15 minutes, 1 hour and 3 hours. Only after 4 failures in a row (**Failed checks
before alert** in **Settings → General**) it is shown as failed and sent, as one message for all images affected.
Until then the last known state stays. Agents likewise report Docker as unreachable after 2 minutes, and are reported
as disconnected after 90 seconds, or 5 minutes after DockerUC started. **Agent connected** is only sent for an agent
that was reported as disconnected.

Failed deliveries are retried up to 6 times. Each attempt is shown in **Events**, where you can also retry by hand.

## Account security

**Settings → Security** has three options:

- **Two-factor authentication:** scan the QR code with an authenticator app and enter a code to turn it on. Save the
  10 backup codes it shows; each works once. Sign-ins then ask for a code, and **Trust this device** skips it for 30
  days.
- **Login notifications:** pick the channels that get a message for every sign-in, with the method, device and IP
  address.
- **Devices:** lists every signed-in device. Tick devices and use **Sign out selected**, or **Sign out all**.

## Reverse proxy, Coolify and Cloudflare

- Set `BASE_URL` to the public HTTPS URL. API requests from any other origin are refused.
- The proxy must pass WebSockets for `/api/agents/ws`.
- Client IPs are only taken from a proxy on a private network, and `CF-Connecting-IP` only when that proxy was reached
  from Cloudflare.
- **Coolify:** deploy `docker-compose.yml`, set the domain and env vars, and keep `/data` on a persistent volume.
- **Cloudflare:** agents can be blocked as bots. Disable **Bot Fight Mode**, or add a WAF custom rule that skips
  security features for `starts_with(http.request.uri.path, "/api/agents/")`.

## Reset password

```bash
docker exec -it dockeruc bun src/server/cli.ts reset-password 'new-password'
```

If you lose your authenticator app and backup codes, turn off two-factor authentication:

```bash
docker exec -it dockeruc bun src/server/cli.ts disable-2fa
```

## Read a saved file

Prints a compose file or `.env` from a backup, with its secrets. The paper icon in **Backups** shows the full command:

```bash
docker exec dockeruc bun src/server/cli.ts backup-file <backup-id> /srv/app/.env > .env
```
