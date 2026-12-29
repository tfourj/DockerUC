# Versioning

The server and the agent have separate versions and releases. Both use `X.Y.Z`.

| Component   | Tag            | Publishes                                                                                        |
| ----------- | -------------- | ------------------------------------------------------------------------------------------------ |
| Server + UI | `vX.Y.Z`       | `ghcr.io/tfourj/dockeruc` image (amd64, arm64) and a GitHub release                              |
| Agent       | `agent-vX.Y.Z` | `ghcr.io/tfourj/dockeruc-agent` image (amd64, arm64, armv7) and a GitHub release with binaries, install scripts and checksums |

```bash
git tag -a v1.2.3 -m "DockerUC v1.2.3" && git push origin v1.2.3
git tag -a agent-v1.2.3 -m "DockerUC agent v1.2.3" && git push origin agent-v1.2.3
```

- Every push to `main` publishes the server and agent images as `dev`. A newer push cancels the older build.
- `latest` moves only with a stable release.
- Server releases are the repository's **latest** release. Agent releases never are.
- Publish an agent release before installing the first agent; the binary and the image come from it.
- Installs, agent updates and the server's update check use the newest `agent-vX.Y.Z` release, found through the
  GitHub API.
- Agent and server versions do not need to match. The agent's `protocol_version` in `agent-release.json` decides
  compatibility, and the server ignores agent releases with a different protocol.
- `agent/MIN_SERVER_VERSION` is the oldest server version an agent works with. Raise it when a new agent needs a newer
  server, and publish that server release first. Servers hold the agent update back until they have this version.
- Server builds of a commit without a `vX.Y.Z` tag show the short commit instead of a version.
