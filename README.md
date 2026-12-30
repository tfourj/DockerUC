<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-white.svg">
    <img src="docs/assets/logo-black.svg" alt="DockerUC logo" width="96">
  </picture>
</p>

<h1 align="center">DockerUC</h1>

<p align="center">
  Self-hosted Docker image update checker.<br>
  Shows the images on all your servers with their current and latest versions, and tells you when one is outdated.
</p>

> [!NOTE]
> This app was developed using AI tools.

## Screenshots

| Dashboard | Images |
| --- | --- |
| ![Dashboard](docs/assets/screenshots/dashboard.webp) | ![Images](docs/assets/screenshots/images.webp) |
| **Backups** | **Scripts** |
| ![Backups](docs/assets/screenshots/backups.webp) | ![Scripts](docs/assets/screenshots/script.webp) |

More in [docs/SCREENSHOTS.md](docs/SCREENSHOTS.md).

## Features

- All servers, Compose projects and services in one place
- Current and latest version of each image, marked as major, minor, patch or a new build of the same tag
- Lightweight Linux agent, run with Docker Compose or as a systemd service, no open ports or certificates
- Agent connection encrypted end to end, also over plain HTTP
- Agents only read from Docker unless you allow container updates or backups on a server
- Docker Hub, GHCR, Quay, LSCR and any other registry, with sign-ins for private images
- Settings per service, or shared by custom groups of services across servers
- Minimum age for updates, also for images with daily builds, and pre-releases left out even when `latest` points at one
- Exclude containers and images per server, with a preset for Coolify
- Skip a version, ignore an image or choose which updates to follow for each one
- Alerts for new updates, installed updates, failed checks and unreachable servers
- Optional automatic container updates, undone when the new build does not start
- Install minor and major versions by hand, with the compose file kept in step
- Optional encrypted S3 backups of a project every day or before its update, with restore
- Daily, weekly and monthly backups to keep per project, and a file explorer for each backup
- Scripts around updates and backups of a project, with a prompt generator to have an AI write them
- Start, stop and restart containers
- DockerUC and its agents can update themselves
- Custom message templates
- Two-factor authentication and optional notifications for new sign-ins
- Indicator on every page that lists running updates, backups, restores and checks
- Dashboard with available updates, update history and event log
- Dark and light mode

## Comparison

| | DockerUC | [Watchtower][1] | [WUD][2] | [Tugtainer][3] | [Diun][4] |
| --- | --- | --- | --- | --- | --- |
| Web UI | Yes | No | Yes | Yes | No |
| Several servers | Yes | One per host | Yes | Yes | One per host |
| Installs updates | Yes | Yes | Yes | Yes | No |
| Newer version tags | Yes, by hand | No | Yes | No | Notifies |
| Minimum age | Yes | Optional | Optional | Optional | No |
| Undoes a failed update | Yes | No | Optional | Yes | - |
| Data backup before updates | Yes, S3 | Own script | No | Own script | - |
| Daily backups | Yes, S3 | No | No | No | No |
| Scripts around updates | JSON steps | Shell | Shell, after a check | Shell | Shell, after a check |
| Swarm / Kubernetes | No | No | Both | Swarm | Both |

Based on the documentation of each project in December 2026. Watchtower is the maintained fork.

[1]: https://github.com/nicholas-fedor/watchtower
[2]: https://github.com/getwud/wud
[3]: https://github.com/Quenary/tugtainer
[4]: https://github.com/crazy-max/diun

## Tech Stack

Bun, Hono, SQLite (Drizzle), Better Auth, React, Tailwind CSS, Go (agent)

## Install with Docker Compose

1. Download [docker-compose.yml](docker-compose.yml).
2. Create a `.env` file next to it:

   ```bash
   # Public HTTPS URL, used for login and agent install commands
   BASE_URL=https://dockeruc.example.com

   # Generate each with: openssl rand -base64 32
   # Optional, generated into /data/secrets.json if empty. Never change ENCRYPTION_SECRET later.
   BETTER_AUTH_SECRET=
   ENCRYPTION_SECRET=

   # Optional
   PORT=4322
   # Set to false when DockerUC is reachable without a reverse proxy
   TRUST_PROXY=true
   # Default timezone, can be changed in Settings → General
   TZ=Europe/Berlin
   ```

3. Start it:

   ```bash
   docker compose up -d
   ```

4. Open `BASE_URL` and create your account.
5. Add your machines in **Servers** and install the agent on each one.

See [docs/CONFIGURATION.md](docs/CONFIGURATION.md) for all options and [docs/BUILD.md](docs/BUILD.md) to build from source.
[SECURITY.md](SECURITY.md) explains how DockerUC is secured and how to report a vulnerability.

## Notification providers

- Discord
- Telegram
- ntfy
- Gotify
- Slack
- Pushover
- Email (SMTP)
- Webhook (JSON)

## License

[GPL-3.0](LICENSE)
