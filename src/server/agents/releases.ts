import { and, eq, gt, inArray } from "drizzle-orm";
import { db } from "../db/client";
import { agents, commands, servers } from "../db/schema";
import { env } from "../env";
import { checkImages } from "../images/checker";
import { imageRows, usedImageKeys } from "../images/view";
import { createLogger } from "../logger";
import { getSettings } from "../settings";
import { isNewerVersion, parseVersion } from "../../shared/version";
import { AGENT_IMAGE, neededServerVersion, rememberRelease, SERVER_IMAGE, updateServerFirst } from "./compatibility";
import { agentHub } from "./hub";
import { PROTOCOL_VERSION } from "./protocol";
import { queueAgentEvent } from "./agent-events";

const log = createLogger("releases");

const UPDATE_TTL_MS = 10 * 60 * 1000;
/** After a failed automatic update, wait this long before trying the same release again. */
const FAILED_RETRY_MS = 6 * 60 * 60 * 1000;

export type LatestRelease = {
  version: string;
  /** Oldest DockerUC version it works with. The first releases do not say. */
  minServerVersion: string | null;
  url: string;
  checkedAt: number;
} | null;

/** Release tag prefix and manifest of the agent. */
export const AGENT_TAG_PREFIX = "agent-v";
const MANIFEST = "agent-release.json";

let latest: LatestRelease = null;
let lastError: string | null = null;
/** When releases were last looked up, whether or not anything was found. */
let lastCheckedAt: number | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;

export function latestAgentRelease() {
  return { latest, error: lastError, checkedAt: lastCheckedAt };
}

type GitHubRelease = { tag_name?: string; draft?: boolean; prerelease?: boolean };

/** Version of the newest stable <prefix>X.Y.Z release. Server releases are skipped. */
export function newestVersion(releases: GitHubRelease[], prefix: string): string | null {
  let best: string | null = null;
  for (const release of releases) {
    if (release.draft || release.prerelease) continue;
    const tag = release.tag_name ?? "";
    if (!tag.startsWith(prefix)) continue;
    const version = tag.slice(prefix.length);
    if (/^\d+\.\d+\.\d+$/.test(version) && (!best || isNewerVersion(version, best))) best = version;
  }
  return best;
}

/** Version of the newest stable agent-vX.Y.Z release. */
export function newestAgentVersion(releases: GitHubRelease[]): string | null {
  return newestVersion(releases, AGENT_TAG_PREFIX);
}

const HEADERS = { "User-Agent": "dockeruc" };

async function readManifest(latestVersion: string): Promise<NonNullable<LatestRelease>> {
  const manifest = MANIFEST;
  const tag = `${AGENT_TAG_PREFIX}${latestVersion}`;
  const res = await fetch(`https://github.com/${env.agentRepo}/releases/download/${tag}/${manifest}`, {
    headers: HEADERS,
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`could not read ${manifest} of ${tag} (GitHub returned ${res.status})`);
  const body = (await res.json()) as { version?: string; protocol_version?: number; min_server_version?: string };
  const version = body.version ?? "";
  if (!parseVersion(version) || version !== latestVersion) {
    throw new Error(`${tag} has ${manifest} version ${version || "(missing)"}`);
  }
  if (body.protocol_version !== PROTOCOL_VERSION) {
    throw new Error(
      `release v${version} uses agent protocol ${body.protocol_version}, this server needs ${PROTOCOL_VERSION}`,
    );
  }
  const minServerVersion = parseVersion(body.min_server_version) ? body.min_server_version! : null;
  const url = `https://github.com/${env.agentRepo}/releases/tag/${tag}`;
  return { version, minServerVersion, url, checkedAt: Date.now() };
}

/**
 * Find the newest agent release and read its manifest. Agent releases are never the repository's latest release
 * (server releases are), so this lists releases through the GitHub API: one unauthenticated call per check, well
 * within the hourly limit at the shortest check interval.
 */
export async function fetchLatestReleases() {
  const list = await fetch(`https://api.github.com/repos/${env.agentRepo}/releases?per_page=100`, {
    headers: { ...HEADERS, Accept: "application/vnd.github+json" },
    signal: AbortSignal.timeout(15_000),
  });
  if (list.status === 403 || list.status === 429) throw new Error("GitHub API rate limit reached, try again later");
  if (!list.ok) throw new Error(`GitHub returned ${list.status} listing releases of ${env.agentRepo}`);
  const releases = (await list.json()) as GitHubRelease[];
  const version = newestAgentVersion(releases);
  try {
    return { release: version ? await readManifest(version) : null, error: null };
  } catch (error) {
    return { release: latest, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Run a release lookup and remember its outcome. Returns false when GitHub could not be asked at all. */
async function refreshReleases(): Promise<boolean> {
  lastCheckedAt = Date.now();
  try {
    const result = await fetchLatestReleases();
    latest = result.release;
    lastError = result.error;
  } catch (error) {
    lastError = error instanceof Error ? error.message : String(error);
    rememberRelease(latest, lastError);
    log.warn("agent release check failed", { error: lastError });
    return false;
  }
  rememberRelease(latest, lastError);
  if (lastError) log.warn("agent release check failed", { error: lastError });
  else log.info("agent release check done", { latest: latest?.version ?? null });
  return true;
}

/** Ask an agent to run its fixed self-update. The command carries no URL or path. */
export function requestAgentUpdate(agentId: string) {
  db.update(agents)
    .set({ updateStatus: "updating", lastUpdateError: null, updateCheckedAt: new Date() })
    .where(eq(agents.id, agentId))
    .run();
  return agentHub.send(agentId, "update", { ttlMs: UPDATE_TTL_MS });
}

type AgentRow = typeof agents.$inferSelect;

function serverName(agent: AgentRow) {
  const server = db.select({ name: servers.name }).from(servers).where(eq(servers.id, agent.serverId)).get();
  return server?.name ?? agent.hostname ?? "server";
}

const updateAge = ({ updateCheckedAt }: AgentRow, now: number) =>
  updateCheckedAt ? now - updateCheckedAt.getTime() : Infinity;

/** Whether an agent installs an update now. One that never got an answer stops counting once it expires. */
export function isAgentUpdating(agent: AgentRow, now = Date.now()): boolean {
  const active = agent.updateStatus === "updating" || agent.updateStatus === "restarting";
  return active && updateAge(agent, now) < UPDATE_TTL_MS;
}

/**
 * Whether an automatic update should wait. An update that never got an answer (agent went offline)
 * stops blocking once it expires, and a failed one is retried after a few hours, not on every check.
 */
function autoUpdateBlocked(agent: AgentRow, now = Date.now()) {
  if (agent.updateStatus === "failed") return updateAge(agent, now) < FAILED_RETRY_MS;
  return isAgentUpdating(agent, now);
}

/** Record a newer release for this agent and start an update when automatic updates are on. */
function handleAgentRelease(agent: AgentRow, release: NonNullable<LatestRelease>) {
  if (!isNewerVersion(release.version, agent.version)) return;
  const name = serverName(agent);
  const needed = neededServerVersion();
  if (agent.latestVersion !== release.version) {
    db.update(agents)
      .set({ latestVersion: release.version, updateCheckedAt: new Date() })
      .where(eq(agents.id, agent.id))
      .run();
    queueAgentEvent("agent_update_available", {
      agentId: agent.id,
      serverId: agent.serverId,
      server: name,
      title: `Agent update available for ${name}`,
      message:
        `Agent v${release.version} is available for ${name} (running v${agent.version})` +
        (needed ? `, ${updateServerFirst(needed)}` : ""),
      version: release.version,
      data: { server: name, version: release.version, currentVersion: agent.version },
    });
  }
  if (needed) return;
  if (agent.mode === "binary" && agent.autoUpdate && agentHub.isConnected(agent.id) && !autoUpdateBlocked(agent)) {
    log.info("starting automatic agent update", { agentId: agent.id, to: release.version });
    requestAgentUpdate(agent.id);
  }
}

/** Looks up the image of agents that run as a container, so Images shows a new release without waiting. */
function checkAgentImage() {
  const keys = usedImageKeys().filter((key) => key.startsWith(`${AGENT_IMAGE}:`));
  if (keys.length) void checkImages(keys, "release");
}

/** Looks for the DockerUC version that agents wait for, so that it is installed without waiting for the next check. */
function checkServerImage() {
  const needed = neededServerVersion();
  if (!needed) return;
  const keys = usedImageKeys().filter((key) => key.startsWith(`${SERVER_IMAGE}:`));
  const behind = imageRows(keys).filter(({ version }) => isNewerVersion(needed, version));
  if (behind.length) void checkImages(behind.map(({ key }) => key), "release");
}

/** The image is published before its release, so it is only looked up for a new one, or when asked to with `now`. */
export async function checkForAgentUpdates({ now = false } = {}) {
  const known = latest?.version;
  const asked = await refreshReleases();
  if (now || latest?.version !== known) checkAgentImage();
  if (!asked) return;
  checkServerImage();
  if (!latest) return;
  for (const agent of db.select().from(agents).all()) handleAgentRelease(agent, latest);
}

/** Longest wait for an agent to download, verify and install an update before answering. */
const UPDATE_WAIT_MS = 2 * 60 * 1000;

export type UpdateCheck =
  | { ok: true; status: "current" | "updating"; version: string | null; latestVersion: string }
  | { ok: false; error: string };

/**
 * "Check for update" from the UI: look up the latest release now and, only if it is newer,
 * ask the agent to update and wait for its answer.
 */
export async function checkAgentUpdateNow(agentId: string): Promise<UpdateCheck> {
  const agent = db.select().from(agents).where(eq(agents.id, agentId)).get();
  if (!agent) return { ok: false, error: "no agent paired" };
  if (agent.mode === "docker") return { ok: false, error: "update the dockeruc-agent image to update this agent" };
  if (!agentHub.isConnected(agent.id)) return { ok: false, error: "agent is not connected" };
  await refreshReleases();
  if (lastError) return { ok: false, error: `could not check for releases: ${lastError}` };
  const release = latest;
  if (!release) return { ok: false, error: "no release of this agent has been published yet" };

  if (!isNewerVersion(release.version, agent.version)) {
    db.update(agents)
      .set({
        updateStatus: "current",
        latestVersion: release.version,
        lastUpdateError: null,
        updateCheckedAt: new Date(),
      })
      .where(eq(agents.id, agent.id))
      .run();
    return { ok: true, status: "current", version: agent.version, latestVersion: release.version };
  }

  const needed = neededServerVersion();
  if (needed) return { ok: false, error: updateServerFirst(needed) };

  // Join an update that is already running (automatic, or an earlier click) instead of starting another.
  const running = db
    .select()
    .from(commands)
    .where(
      and(
        eq(commands.agentId, agent.id),
        eq(commands.type, "update"),
        inArray(commands.status, ["pending", "sent"]),
        gt(commands.expiresAt, new Date()),
      ),
    )
    .get();
  const command = running ?? requestAgentUpdate(agent.id);
  const ack = await agentHub.waitForAck(command.id, UPDATE_WAIT_MS);
  if (!ack.ok) return { ok: false, error: ack.error ?? "update failed" };
  const latestVersion = typeof ack.result?.latestVersion === "string" ? ack.result.latestVersion : release.version;
  return { ok: true, status: ack.result?.updated ? "updating" : "current", version: agent.version, latestVersion };
}

// An agent that was offline during the last check updates as soon as it reconnects.
agentHub.onConnect((agentId) => {
  const agent = db.select().from(agents).where(eq(agents.id, agentId)).get();
  if (agent && latest) handleAgentRelease(agent, latest);
});

agentHub.onAck((command, ack) => {
  if (command.type !== "update") return;
  const agent = db.select().from(agents).where(eq(agents.id, command.agentId)).get();
  if (!agent) return;
  if (!ack.ok) {
    db.update(agents)
      .set({ updateStatus: "failed", lastUpdateError: ack.error ?? "update failed", updateCheckedAt: new Date() })
      .where(eq(agents.id, agent.id))
      .run();
    const name = serverName(agent);
    queueAgentEvent("agent_update_failed", {
      agentId: agent.id,
      serverId: agent.serverId,
      server: name,
      title: `Agent update failed on ${name}`,
      message: `Agent on ${name} could not update: ${ack.error ?? "unknown error"}`,
      version: agent.version,
      error: ack.error,
      data: { server: name, version: agent.version, error: ack.error },
    });
    return;
  }
  const updated = ack.result?.updated === true;
  db.update(agents)
    .set({
      updateStatus: updated ? "restarting" : "current",
      latestVersion: typeof ack.result?.latestVersion === "string" ? ack.result.latestVersion : agent.latestVersion,
      updateCheckedAt: new Date(),
    })
    .where(eq(agents.id, agent.id))
    .run();
});

export function startReleaseChecks() {
  const schedule = (delay: number) => {
    timer = setTimeout(async () => {
      await checkForAgentUpdates();
      schedule(getSettings().agentUpdateCheckMinutes * 60_000);
    }, delay);
  };
  if (!timer) schedule(30_000);
}
