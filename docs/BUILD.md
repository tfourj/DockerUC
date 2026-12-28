# Building and Development

## Build the images from source

```bash
BASE_URL=https://dockeruc.example.com docker compose -f docker-compose-local.yml up -d --build
docker build -t dockeruc-agent:local agent
```

## Development

Requires [Bun](https://bun.sh) and, for the agent, [Go](https://go.dev).

```bash
bun install
bun run dev        # API on port 4322
bun run dev:web    # UI on port 5173, /api proxied to 4322
```

Other scripts:

```bash
bun run test         # tests
bun run typecheck    # TypeScript
bun run build        # frontend into dist/web
bun run db:generate  # create a migration after editing src/server/db/schema.ts
cd agent && go test ./...
DOCKERUC_TEST_DOCKER=1 go test ./internal/docker    # also replaces its own test containers on the local Docker
```

Run an agent from source against a local Docker:

```bash
cd agent
export DOCKERUC_AGENT_STATE_DIR=./dist/state
go run ./cmd/dockeruc-agent enroll --server http://localhost:4322 --token <token>
go run ./cmd/dockeruc-agent serve
```

## Releases

The server and the agent are tagged and released separately, see [VERSIONING.md](VERSIONING.md).

See [STRUCTURE.md](STRUCTURE.md) for the code layout and [DATABASE.md](DATABASE.md) for the schema.
