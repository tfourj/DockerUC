# Security

DockerUC runs in one place and can change containers on many machines, so it is built to limit what a stolen login, a
forged connection or a hacked server can do. This page describes how, and what it does not protect against.

## Report a vulnerability

Use [Report a vulnerability](https://github.com/tfourj/DockerUC/security/advisories/new) on GitHub, not a public
issue. Include the version and the steps to reproduce it. Fixes are made for the newest release only.

## How it is built

```text
browser ── HTTPS ──> DockerUC server <── encrypted WebSocket ── agent ──> Docker
                         │                                        │
                         └── registries, S3, notifications        └── S3, with temporary links
```

- **Agents connect out.** Your machines need no open port for DockerUC.
- **The machine decides.** Agents only read from Docker until updates or backups are allowed on the machine itself.
  The server cannot turn this on.
- **Commands are a fixed list.** The server can ask for an update, start, stop, restart, backup or restore of a
  service. There is no command that runs a shell or a program of the server's choice. Scripts only combine these, and can
  add folders to backups only where the machine allows them.
- **Secrets stay on the server.** Saved passwords and tokens are never returned to the browser.

### Login

- One account. Registration closes once it exists.
- Passwords have at least 8 characters and are hashed with scrypt.
- Optional two-factor authentication with 10 backup codes that work once each.
- 5 attempts per minute and IP address for passwords and codes.
- Session cookies are `HttpOnly`, `SameSite=Lax`, and `Secure` when `BASE_URL` uses HTTPS. Sessions end after 30 days
  without use, and each device can be signed out in **Settings → Security**.
- Optional notification for every sign-in.

### Agent connection

- The install token works once, expires after 15 minutes and is stored as a hash. It contains the server's public key,
  so the agent refuses any other server from the first connection on.
- Each agent creates its own Ed25519 key. Both sides sign the handshake.
- Every connection gets new X25519 keys, and all messages after the handshake are encrypted with AES-256-GCM. A changed,
  repeated or reordered message ends the connection. This also holds over plain HTTP.

### Stored data

| Data | Protection |
| --- | --- |
| Registry passwords, S3 secret, channel settings, server key | AES-256-GCM with a key from `ENCRYPTION_SECRET` |
| Two-factor secret and backup codes | Encrypted with `BETTER_AUTH_SECRET` |
| Backups | AES-256-GCM on the machine, before upload, with a separate key for each backup |
| Keys of an agent | A file only root can read on its machine |

Without own values, both secrets are generated into `/data/secrets.json`, next to the database.

## Attack vectors

| Attack | What stops it |
| --- | --- |
| Guessing the password | Rate limit, two-factor authentication, sign-in notifications |
| Other websites sending requests (CSRF) | Changes are only accepted from the origin of `BASE_URL`, `SameSite` cookies |
| Injected scripts (XSS) | Content Security Policy that only allows DockerUC's own scripts |
| Clickjacking | DockerUC cannot be shown in a frame |
| Faking an IP address to avoid the rate limit | Proxy headers only count from a private address, `CF-Connecting-IP` only through Cloudflare |
| Reading or changing agent traffic | Encryption and signed handshake, independent of HTTPS |
| Pretending to be the server or an agent | Both must prove they hold the key known from pairing |
| Reusing an install token | Works once, for 15 minutes |
| Reading `.env` files through the web app | It never returns them, and hides values in compose files. The originals need shell access |
| Reading or changing backups in the storage | Encrypted and authenticated. Moved, missing or changed parts are detected |
| Stealing S3 credentials from a machine | Agents only get temporary links to the parts of one backup |
| Stealing a registry password by changing its address | A saved password is dropped when the host changes, and not sent along with redirects |
| Installing another image | The agent only accepts the image a container already uses, and pulls the exact digest that was checked |
| A malicious new release of an image | Automatic updates wait for the minimum age, 1 day by default |
| A damaged agent download | HTTPS only, and the checksum must match |

## If something is taken over

**Your login:** an attacker can do what you can: see your images, install updates, restore old backups, and stop
containers where updates are allowed. They cannot read saved passwords, `.env` files or the content of backups, only
the names of files in them. They can make the server send requests to addresses it can reach, and can send the saved
token of a channel to another address by changing the channel's server.

**The DockerUC server:** an attacker with control of the process or of `/data` and its secrets can read everything
stored there, including the backups. On a machine that allows nothing, they only see image and container details. With
updates allowed, they can install any published version of the images in use, also an old one with known holes. With
backups allowed, they can read and replace the data of its containers, which can be enough to take over the machine.

**An agent's machine:** its key gives access to its own connection only. It can report wrong data about itself and,
while a backup or restore of it runs, reach that backup. It cannot see other machines.

**The database alone:** passwords are hashed and secrets encrypted. Image names, IP addresses and events are readable.

## What it does not protect against

- **Access to Docker is root access.** The agent limits itself, but whoever controls the agent or its socket controls
  the machine. Mounting `docker.sock` with `:ro` does not change that.
- **Images are not scanned and signatures are not checked.** The minimum age only gives others time to notice a bad
  release, and updates by hand skip it.
- **Plain HTTP exposes your login.** Only agent traffic is encrypted without HTTPS.
- **Until you create the account, anyone who can open DockerUC can.**

## Recommended setup

1. Use HTTPS, and create the account right after the first start.
2. Turn on two-factor authentication and login notifications.
3. Set `TRUST_PROXY=false` when there is no reverse proxy. Clients could otherwise fake their IP address.
4. Set `BETTER_AUTH_SECRET` and `ENCRYPTION_SECRET` yourself, and keep a copy outside the server. Backups cannot be
   opened without `ENCRYPTION_SECRET`.
5. Allow updates and backups only on machines that need them.
6. Give registry tokens read access only, and use an S3 key limited to one bucket.
7. Put a [socket proxy](docs/CONFIGURATION.md#what-the-agent-can-access) in front of Docker for agents that only read.
8. Do not open DockerUC to the internet if you do not need to, for example use a VPN.
