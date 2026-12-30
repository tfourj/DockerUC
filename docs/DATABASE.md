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
`can_update`, `can_control`, `can_backup`, and `backup_paths` with the folders scripts may add to backups.
`disconnect_notified` is set while it is reported as disconnected.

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

**`service_updates`** one row per server, project and service. Kept when the service is gone for a while, so each update
is sent once.

| Column                            | Notes                                                 |
| --------------------------------- | ----------------------------------------------------- |
| `auto_update`, `backup_mode`      | Override the settings of the server                   |
| `policy`, `min_age_minutes`       | Override the defaults from the settings               |
| `ignored`, `prereleases`          |                                                       |
| `group_id`                        | Group whose settings are used instead of the ones above |
| `skipped`                         | Updates to leave out                                  |
| `status`, `target`, `error`       | Last container update, `target` is a digest, or `tag:` and a version |
| `notified`                        | Updates already notified                              |

**`settings_groups`** groups of services with shared settings, in the same columns as above

**`images`** what the registry offers for each `registry/repository:tag`, shared by all servers

| Column                            | Notes                                                 |
| --------------------------------- | ----------------------------------------------------- |
| `digest`, `version`, `created_at` | What the tag points at now                            |
| `newer`                           | Newer version tags its services want to know, and when they came out |
| `digest_since`, `digest_seen_at`  | When the tag moved to the digest, and the last check that saw it there |
| `builds`                          | Builds the tag pointed at before, newest first        |
| `checked_at`, `error`, `failures` | Last check                                            |

**`check_runs`** one row per run of image checks: its `reason`, start and end, the number of `images` looked up, those
`changed` in the registry, and the `failures` with their error. Kept as long as events.

**`registries`** sign-ins for private registries, with *encrypted* `password_enc`.

## Backups

**`backups`** one row per backup of a Compose project. Kept without a `server_id` when its server is removed.

| Column                     | Notes                                                        |
| -------------------------- | ------------------------------------------------------------ |
| `status`                   | `running`, `done`, `failed` or `restoring`                   |
| `path`, `chunks`, `size`   | Folder in the storage and the objects in it                  |
| `index_chunks`             | Objects after those, which hold the list of its files        |
| `sources`, `skipped`       | Volumes and folders that were saved or left out              |
| `include`, `exclude`       | Folders that scripts added, and patterns they left out       |
| `files`                    | Paths of the compose files and `.env` files in it            |
| `images`                   | Builds and versions the services ran, for a restore          |
| `update`, `scheduled`      | Update that waited for it, or whether it is a daily backup   |
| `restored_at`, `restore_error` | Last restore                                             |
| `verified_at`, `verify_result`, `verify_error` | Last check: `ok`, `damaged` or `unknown`   |
| `unpacked_size`            | Size of the data in it, known once verified                  |

**`backup_schedules`** one row per project with daily backups: `time`, `stop`, `folders`, and `keep_last`, `keep_daily`,
`keep_weekly` and `keep_monthly`. Runs planned up to `handled_at` are done. `error` is why a run that is due could not
start, `notified` whether that was sent.

## Scripts

**`scripts`** `content` as JSON, the project it belongs to, `enabled`, and when it last ran and why that failed.

**`script_runs`** updates and backups with scripts that are not over yet: `phase`, the steps in `plan`, and the services
in `stopped` that have to start again.

## Events and delivery

**`events`** type, severity, server id, title, message and template data.

**`channels`** type, *encrypted* `config_enc`, enabled, subscribed events, optional server filter and template
overrides.

**`deliveries`** one row per event and channel, with status, attempts and the next retry.
**`delivery_attempts`** every send attempt.
