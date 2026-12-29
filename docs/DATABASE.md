# Database Schema

SQLite via Drizzle ORM. The schema lives in `src/server/db/schema.ts`, migrations are generated into `drizzle/`
and applied automatically on startup. Timestamps are stored as Unix milliseconds.

Values marked *encrypted* are AES-256-GCM ciphertext (key derived from `ENCRYPTION_SECRET`).

## Auth (Better Auth)

| Table          | Purpose                                                                      |
| -------------- | ---------------------------------------------------------------------------- |
| `user`         | The one account. A trigger refuses a second row                              |
| `session`      | Login sessions, with `last_active_at` and `last_ip`                          |
| `account`      | Password hash                                                                |
| `verification` | Short-lived verification tokens, 2FA challenges and trusted devices          |
| `two_factor`   | TOTP secret and backup codes, encrypted with `BETTER_AUTH_SECRET`            |

## Settings

**`settings`** key/value pairs: `app` holds the settings JSON, `server_signing_key` the *encrypted* Ed25519 key that
agents know the server by. `backup_storage` holds the S3 storage with its *encrypted* secret key.

## Servers and agents

**`servers`** name, description, whether the agent is online, the Docker version, `docker_error` when the agent cannot
read Docker, the patterns in `excluded_images` and `excluded_containers`, `auto_update` for its containers, and
`backup_mode` and `backup_folders` for backups before updates.

**`agents`** one per server: `public_key` (Ed25519, signs the handshake), `mode` (`binary` or `docker`), version, os,
arch, hostname, update state, `auto_update`, and what was allowed on the machine:
`can_update`, `can_control` and `can_backup`. `disconnect_notified` is set while it is reported as disconnected.

**`enrollment_tokens`** one-time install tokens, stored as SHA-256 only, 15 minutes valid.

**`commands`** commands sent to agents, with payload, status, expiry and error.

## Images

**`containers`** one row per server, Compose project and service

| Column                      | Notes                                                       |
| --------------------------- | ----------------------------------------------------------- |
| `project`, `service`        | Project is empty without Compose                            |
| `resource_name`             | Name of the resource in Coolify, null without it            |
| `replicas`, `state`         |                                                             |
| `image`                     | As written in the Compose file                              |
| `image_key`                 | Row in `images`, null when there is no tag to follow        |
| `image_id`, `digests`, `version`, `source_url` | What is installed                        |

**`service_updates`** one row per server, project and service: its own `auto_update` and `backup_mode` choice and
the `status`, `target` (a digest, or `tag:` and a version) and error of its last container update. `notified` lists the
updates already notified. Kept when the service is gone for a while, so each update is sent once.

**`images`** what the registry offers for each `registry/repository:tag`, shared by all servers

| Column                            | Notes                                                 |
| --------------------------------- | ----------------------------------------------------- |
| `digest`, `version`, `created_at` | What the tag points at now                            |
| `newest_tag`, `newest_major`      | Newer version tags of the same and of a later major version |
| `digest_since`, `newest_since`, `major_since` | When they came out, for the minimum age               |
| `checked_at`, `error`, `failures` | Last check                                            |
| `policy`, `min_age_minutes`       | Override the defaults from the settings               |
| `ignored`, `prereleases`, `skipped` | `skipped` lists the updates to leave out            |

**`registries`** sign-ins for private registries, with *encrypted* `password_enc`.

## Backups

**`backups`** one row per backup of a Compose project. Kept without a `server_id` when its server is removed.

| Column                     | Notes                                                        |
| -------------------------- | ------------------------------------------------------------ |
| `status`                   | `running`, `done`, `failed` or `restoring`                   |
| `path`, `chunks`, `size`   | Folder in the storage and the objects in it                  |
| `sources`, `skipped`       | Volumes and folders that were saved or left out              |
| `files`                    | Paths of the compose files and `.env` files in it            |
| `images`                   | Builds the services ran, for a restore                       |
| `update`                   | Update that waited for it, null when made by hand            |
| `restored_at`, `restore_error` | Last restore                                             |
| `verified_at`, `verify_result`, `verify_error` | Last check: `ok`, `damaged` or `unknown`   |
| `unpacked_size`            | Size of the data in it, known once verified                  |

## Events and delivery

**`events`** type, severity, server id, title, message and template data.

**`channels`** type, *encrypted* `config_enc`, enabled, subscribed events, optional server filter and template
overrides.

**`deliveries`** one row per event and channel, with status, attempts and the next retry.
**`delivery_attempts`** every send attempt.
