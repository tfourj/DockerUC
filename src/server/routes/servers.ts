import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { AGENT_IMAGE } from "../agents/compatibility";
import { createEnrollmentToken } from "../agents/enroll";
import { agentHub } from "../agents/hub";
import { checkAgentUpdateNow } from "../agents/releases";
import { serializeAgent } from "../agents/serialize";
import { db } from "../db/client";
import { agents, servers } from "../db/schema";
import { env } from "../env";
import { dropExcluded } from "../images/inventory";
import { listImages, type ImageView } from "../images/view";
import { BACKUP_MODES } from "../../shared/backups";
import { patternsSchema, type Exclusions } from "../../shared/exclude";
import { compareNames } from "../../shared/sort";
import { parseBody } from "./util";

export const serverRoutes = new Hono();

type ServerRow = typeof servers.$inferSelect;

const SCRIPT_BASE = `https://raw.githubusercontent.com/${env.agentRepo}/main/agent`;

function agentOf(serverId: string) {
  return db.select().from(agents).where(eq(agents.serverId, serverId)).get();
}

function findServer(id: string) {
  return db.select().from(servers).where(eq(servers.id, id)).get();
}

export function serializeServer(server: ServerRow, images: ImageView[] = listImages(server.id)) {
  return {
    ...server,
    agent: serializeAgent(agentOf(server.id)),
    counts: {
      projects: new Set(images.map((i) => i.project).filter(Boolean)).size,
      services: images.length,
      /** Services whose newer builds are installed automatically. */
      auto: images.filter((i) => i.auto).length,
      updates: images.filter((i) => i.status === "update").length,
      errors: images.filter((i) => i.status === "error").length,
    },
  };
}

export function listServers() {
  const images = listImages();
  return db
    .select()
    .from(servers)
    .all()
    .sort((a, b) => compareNames(a.name, b.name))
    .map((server) => serializeServer(server, images.filter((i) => i.serverId === server.id)));
}

type Permissions = { updates: boolean; backups: boolean };

function composeFile(token: string, { updates, backups }: Permissions) {
  const allow =
    (updates ? '\n      DOCKERUC_ALLOW_UPDATES: "true"' : "") +
    (backups ? '\n      DOCKERUC_ALLOW_BACKUPS: "true"' : "");
  const socket = `/var/run/docker.sock:/var/run/docker.sock${updates || backups ? "" : ":ro"}`;
  return `services:
  dockeruc-agent:
    image: ${AGENT_IMAGE}:latest
    container_name: dockeruc-agent
    restart: unless-stopped
    environment:
      DOCKERUC_SERVER: ${env.baseUrl}
      DOCKERUC_TOKEN: ${token}${allow}
    volumes:
      - ${socket}
      - dockeruc-agent:/data

volumes:
  dockeruc-agent:
`;
}

function enrollment(serverId: string) {
  const { token, expiresAt } = createEnrollmentToken(serverId);
  const install = `curl -fsSL ${SCRIPT_BASE}/install.sh | sh -s -- --server ${env.baseUrl} --token ${token}`;
  const methods = (allow: Permissions) => {
    const flags = (allow.updates ? " --allow-updates" : "") + (allow.backups ? " --allow-backups" : "");
    return { command: install + flags, compose: composeFile(token, allow) };
  };
  return {
    expiresAt,
    ...methods({ updates: false, backups: false }),
    /** The same with permissions. */
    withUpdates: methods({ updates: true, backups: false }),
    withBackups: methods({ updates: false, backups: true }),
    withBoth: methods({ updates: true, backups: true }),
    uninstallCommand: `curl -fsSL ${SCRIPT_BASE}/uninstall.sh | sh`,
  };
}

const serverInput = z.object({
  name: z.string().trim().min(1).max(64),
  description: z.string().trim().max(300).nullable().default(null),
  excludedImages: patternsSchema.optional(),
  excludedContainers: patternsSchema.optional(),
  autoUpdate: z.boolean().optional(),
  backupMode: z.enum(BACKUP_MODES).optional(),
  backupFolders: z.boolean().optional(),
});

const unique = (patterns: string[]) => [...new Set(patterns)];

function setExclusions(server: ServerRow, next: Exclusions): ServerRow {
  const set = { excludedImages: unique(next.excludedImages), excludedContainers: unique(next.excludedContainers) };
  const updated = db.update(servers).set(set).where(eq(servers.id, server.id)).returning().get();
  dropExcluded(updated);
  return updated;
}

/** Services that are no longer excluded come back with a new report. */
function requestReport(serverId: string) {
  const agent = agentOf(serverId);
  if (agent && agentHub.isConnected(agent.id)) agentHub.send(agent.id, "refresh", { ttlMs: 30_000 });
}

serverRoutes.get("/", (c) => c.json({ servers: listServers() }));

serverRoutes.post("/", async (c) => {
  const body = await parseBody(c, serverInput);
  if (body instanceof Response) return body;
  const server = db.insert(servers).values(body).returning().get();
  return c.json({ server: serializeServer(server) }, 201);
});

serverRoutes.get("/:id", (c) => {
  const server = findServer(c.req.param("id"));
  return server ? c.json({ server: serializeServer(server) }) : c.json({ error: "not found" }, 404);
});

serverRoutes.patch("/:id", async (c) => {
  const server = findServer(c.req.param("id"));
  if (!server) return c.json({ error: "not found" }, 404);
  const body = await parseBody(c, serverInput);
  if (body instanceof Response) return body;
  const { excludedImages, excludedContainers, ...set } = body;
  let updated = db
    .update(servers)
    .set({ ...set, updatedAt: new Date() })
    .where(eq(servers.id, server.id))
    .returning()
    .get();
  if (excludedImages || excludedContainers) {
    updated = setExclusions(updated, {
      excludedImages: excludedImages ?? server.excludedImages,
      excludedContainers: excludedContainers ?? server.excludedContainers,
    });
    requestReport(server.id);
  }
  return c.json({ server: serializeServer(updated) });
});

const excludeInput = z.object({ images: patternsSchema.default([]), containers: patternsSchema.default([]) });

/** Adds to the exclusions of a server. */
serverRoutes.post("/:id/exclude", async (c) => {
  const server = findServer(c.req.param("id"));
  if (!server) return c.json({ error: "not found" }, 404);
  const body = await parseBody(c, excludeInput);
  if (body instanceof Response) return body;
  const updated = setExclusions(server, {
    excludedImages: [...server.excludedImages, ...body.images],
    excludedContainers: [...server.excludedContainers, ...body.containers],
  });
  return c.json({ server: serializeServer(updated) });
});

/** Tells a connected agent to forget its pairing. An offline one is refused when it comes back. */
function unpair(serverId: string): boolean {
  const agent = agentOf(serverId);
  if (!agent) return false;
  if (agentHub.isConnected(agent.id)) {
    agentHub.send(agent.id, "unpair", { ttlMs: 30_000 });
    setTimeout(() => agentHub.disconnect(agent.id), 2_000);
  }
  db.delete(agents).where(eq(agents.id, agent.id)).run();
  return true;
}

serverRoutes.delete("/:id", (c) => {
  const server = findServer(c.req.param("id"));
  if (!server) return c.json({ error: "not found" }, 404);
  unpair(server.id);
  db.delete(servers).where(eq(servers.id, server.id)).run();
  return c.json({ ok: true });
});

serverRoutes.post("/:id/enroll", (c) => {
  const server = findServer(c.req.param("id"));
  return server ? c.json(enrollment(server.id)) : c.json({ error: "not found" }, 404);
});

serverRoutes.post("/:id/unpair", (c) => {
  const id = c.req.param("id");
  if (!unpair(id)) return c.json({ error: "no agent paired" }, 404);
  db.update(servers).set({ online: false, dockerError: null }).where(eq(servers.id, id)).run();
  return c.json({ ok: true });
});

/** Has the agent read Docker again now. */
serverRoutes.post("/:id/refresh", async (c) => {
  const agent = agentOf(c.req.param("id"));
  if (!agent) return c.json({ error: "no agent paired" }, 404);
  const ack = await agentHub.sendAndWait(agent.id, "refresh", 30_000);
  return ack.ok ? c.json({ ok: true }) : c.json({ error: ack.error ?? "command failed" }, 502);
});

serverRoutes.post("/:id/check-update", async (c) => {
  const agent = agentOf(c.req.param("id"));
  if (!agent) return c.json({ error: "no agent paired" }, 404);
  const result = await checkAgentUpdateNow(agent.id);
  return result.ok ? c.json(result) : c.json(result, 502);
});

serverRoutes.patch("/:id/auto-update", async (c) => {
  const agent = agentOf(c.req.param("id"));
  if (!agent) return c.json({ error: "no agent paired" }, 404);
  const body = await parseBody(c, z.object({ enabled: z.boolean() }));
  if (body instanceof Response) return body;
  db.update(agents).set({ autoUpdate: body.enabled }).where(eq(agents.id, agent.id)).run();
  return c.json({ ok: true });
});
