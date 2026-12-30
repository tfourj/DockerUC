import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { agentHub } from "../agents/hub";
import { db } from "../db/client";
import { settingsGroups } from "../db/schema";
import { changeSettings, checkImages, checkProgress, nextImageCheck, tagDigest } from "../images/checker";
import { DEFAULT_SERVICE_SETTINGS, serviceSettingsSchema } from "../images/service-settings";
import { queuedUpdates, saveServiceUpdate, startUpdate } from "../images/updates";
import { listImages, serviceRows, usedImageKeys } from "../images/view";
import { findGroup } from "./groups";
import { errorMessage, parseBody } from "./util";

export const imageRoutes = new Hono();

imageRoutes.get("/", (c) => {
  const queued = queuedUpdates();
  const images = listImages().map((image) => ({ ...image, queued: queued.get(image.id) ?? null }));
  return c.json({ images, check: checkProgress(), nextCheckAt: nextImageCheck() });
});

const checkSchema = z.object({ key: z.string().max(600).optional(), serverId: z.string().max(64).optional() });

/** Starts looking up one image, those of one server, or all. The UI follows the progress in GET /. */
imageRoutes.post("/check", async (c) => {
  const body = await parseBody(c, checkSchema);
  if (body instanceof Response) return body;
  const used = usedImageKeys(body.serverId);
  const keys = body.key ? used.filter((key) => key === body.key) : used;
  if (!keys.length) return c.json({ error: "no images to check" }, 404);
  void checkImages(keys, "manual");
  return c.json({ check: checkProgress() });
});

const findService = (id: string) => serviceRows().find((row) => row.container.id === id);

/** Installs the newer build of a service now, even if it is not old enough for an automatic update. */
imageRoutes.post("/:id/update", async (c) => {
  const body = await parseBody(c, z.object({ digest: z.string().max(100).optional() }));
  if (body instanceof Response) return body;
  const row = findService(c.req.param("id"));
  if (!row) return c.json({ error: "not found" }, 404);
  const error = startUpdate(row, body.digest ? { digest: body.digest } : undefined);
  return error ? c.json({ error }, 409) : c.json({ ok: true });
});

/** Installs a newer version, which also changes the tag in the compose file. */
imageRoutes.post("/:id/version", async (c) => {
  const id = c.req.param("id");
  const image = findService(id)?.image;
  if (!image) return c.json({ error: "not found" }, 404);
  const body = await parseBody(c, z.object({ tag: z.string().regex(/^\w[\w.-]{0,127}$/) }));
  if (body instanceof Response) return body;
  let digest: string;
  try {
    digest = await tagDigest(image, body.tag);
  } catch (error) {
    return c.json({ error: `could not read this version: ${errorMessage(error)}` }, 502);
  }
  // Read now: something may have changed while the registry answered.
  const row = findService(id);
  if (!row) return c.json({ error: "not found" }, 404);
  const error = startUpdate(row, { tag: body.tag, digest });
  return error ? c.json({ error }, 409) : c.json({ ok: true });
});

/** Skipped updates kept per service. Older ones are outdated. */
const MAX_SKIPPED = 20;

const settingsSchema = serviceSettingsSchema.partial().extend({
  skip: z.object({ target: z.string().min(1).max(200), skipped: z.boolean() }).optional(),
  /** Null takes it out of its group. */
  groupId: z.string().max(64).nullable().optional(),
});

/** Changes how a service is checked and updated. In a group, that changes the group. Skipping is never shared. */
imageRoutes.patch("/:id/settings", async (c) => {
  const body = await parseBody(c, settingsSchema);
  if (body instanceof Response) return body;
  const row = findService(c.req.param("id"));
  if (!row) return c.json({ error: "not found" }, 404);
  const { skip, groupId, ...settings } = body;
  if (groupId && !findGroup(groupId)) return c.json({ error: "this group does not exist any more" }, 404);
  const { container, group } = row;
  changeSettings(() => {
    if (skip) {
      const others = (row.update?.skipped ?? []).filter((target) => target !== skip.target);
      saveServiceUpdate(container, { skipped: skip.skipped ? [...others, skip.target].slice(-MAX_SKIPPED) : others });
    }
    if (groupId !== undefined) saveServiceUpdate(container, { groupId });
    if (!Object.keys(settings).length) return;
    if (group) db.update(settingsGroups).set(settings).where(eq(settingsGroups.id, group.id)).run();
    else saveServiceUpdate(container, settings);
  });
  return c.json({ ok: true });
});

/** Goes back to the settings of DockerUC and the server. */
imageRoutes.post("/:id/reset", (c) => {
  const row = findService(c.req.param("id"));
  if (!row) return c.json({ error: "not found" }, 404);
  if (row.group) return c.json({ error: "it uses the settings of a group" }, 409);
  changeSettings(() => saveServiceUpdate(row.container, { ...DEFAULT_SERVICE_SETTINGS, skipped: [] }));
  return c.json({ ok: true });
});

const CONTROL_TIMEOUT_MS = 100_000;

/** Starts, stops or restarts the containers of a service and waits until that is done. */
imageRoutes.post("/:id/control", async (c) => {
  const row = findService(c.req.param("id"));
  if (!row) return c.json({ error: "not found" }, 404);
  const body = await parseBody(c, z.object({ action: z.enum(["start", "stop", "restart"]) }));
  if (body instanceof Response) return body;
  const { container, agent } = row;
  if (!agent?.canControl) return c.json({ error: "this is not allowed on this server" }, 409);
  const payload = { project: container.project, service: container.service, action: body.action };
  const ack = await agentHub.sendAndWait(agent.id, "control-container", CONTROL_TIMEOUT_MS, payload);
  return ack.ok ? c.json({ ok: true }) : c.json({ error: ack.error ?? "command failed" }, 502);
});
