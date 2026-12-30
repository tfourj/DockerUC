# Project structure

```
DockerUC/
├── Dockerfile, docker/              Single-container image, entrypoint that drops root
├── docker-compose.yml               Compose file for the published image (-local builds from source)
├── SECURITY.md                      Protection, attack vectors, limits, reporting vulnerabilities
├── drizzle/                         SQL migrations, applied on startup
├── drizzle.config.ts                drizzle-kit config (bun run db:generate)
├── vite.config.ts, components.json  Web UI build, shadcn/ui config
├── src/
│   ├── shared/                      Code used by both server and UI
│   │   ├── images.ts                Image names, version tags, tag policies, update status
│   │   ├── backups.ts               Backup modes, kinds, retention and types
│   │   ├── scripts.ts               Script format, its checks and description, prompt for language models
│   │   ├── names.ts                 Names shown for services, with those from Coolify
│   │   ├── exclude.ts               Patterns for services a server leaves out
│   │   ├── jobs.ts                  Kinds of running jobs
│   │   ├── checks.ts                Reasons and failures of image check runs
│   │   ├── events.ts                Event types, labels, severities, template variables
│   │   ├── channels.ts              Notification channel types and their config fields
│   │   ├── templates.ts             Template rendering and example events
│   │   ├── template-presets.ts      Ready-made template sets
│   │   └── log-buffer.ts, time.ts, version.ts, sort.ts
│   ├── server/
│   │   ├── index.ts                 Entry point: Hono app, WebSocket, background jobs
│   │   ├── env.ts, logger.ts        Env vars, generated secrets, JSON logging, log buffer
│   │   ├── settings.ts, secrets.ts  App settings, encryption box and server signing key
│   │   ├── events.ts, cli.ts        Event log, recovery commands
│   │   ├── event-groups.ts          Holds related events for a moment and sends them as one
│   │   ├── running-jobs.ts          Collects what is running for the indicator on every page
│   │   ├── maintenance.ts           Removes old events, tokens and unused images
│   │   ├── http/                    Security headers, the same-origin check, logs of failed requests
│   │   ├── db/                      Drizzle schema and SQLite client
│   │   ├── auth/                    Better Auth and two-factor setup, login events, sessions
│   │   ├── crypto/                  AES-GCM secret box, Ed25519 signing, encrypted agent session
│   │   ├── agents/                  Agent protocol, enrollment, WebSocket hub, release checks, needed server version
│   │   ├── registry/                Registry API client and sign-in
│   │   ├── images/                  Reported images, scheduled checks, update alerts, container updates
│   │   ├── backups/                 S3 storage, backup and restore jobs, daily schedules, retention, verification, file lists, versions
│   │   ├── scripts/                 Runs scripts around updates and backups, also after a restart
│   │   ├── notify/                  Channel config, providers, templates, delivery retries
│   │   └── routes/                  REST API for the UI and public agent endpoints
│   └── web/                         React UI
│       ├── components/              Layout, shared components, shadcn/ui primitives
│       ├── lib/                     API client, auth client, types, formatting, theme
│       └── pages/                   Dashboard, Servers, Images, Checks, Backups, Scripts, Events, Channels, Logs, Settings, auth
├── agent/                           Go agent with its image, install scripts and the oldest server version it needs
│   ├── internal/core/               Pairing, encrypted connection, commands, updates, service file
│   ├── internal/docker/             Docker API client, image inventory, container updates, backups, files chosen by scripts, SQLite copies, file lists, restore
│   ├── internal/backup/             Encrypted upload and download through signed links
│   └── cmd/dockeruc-agent/          Agent command and its handlers
├── tests/                           bun test suites
├── docs/                            Configuration, build guide, versioning, database, screenshots and logo
└── .github/workflows/               build (checks, Docker image, server release), agent release
```
