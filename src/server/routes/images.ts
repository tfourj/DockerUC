import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { agentHub } from "../agents/hub";
import { db } from "../db/client";
import { images } from "../db/schema";
import { checkImages, checkProgress, nextImageCheck, tagDigest } from "../images/checker";
import { saveServiceUpdate, startUpdate } from "../images/updates";
import { imageRows, listImages, serviceRows, usedImageKeys } from "../images/view";
import { BACKUP_MODES } from "../../shared/backups";
import { MAX_AGE_MINUTES, TAG_POLICIES } from "../../shared/images";
import { errorMessage, parseBody } from "./util";

export const imageRoutes = new Hono();

imageRoutes.get("/", (c) => c.json({ images: listImages(), check: checkProgress(), nextCheckAt: nextImageCheck() }));

/** Skipped updates kept per image. Older ones are outdated. */
const MAX_SKIPPED = 20;

const checkSchema = z.object({ key: z.string().max(600).optional(), serverId: z.string().max(64).optional() });

/** Starts looking up one image, those of one server, or all. The UI follows the progress in GET /. */
imageRoutes.post("/check", async (c) => {
  const body = await parseBody(c, checkSchema);
  if (body instanceof Response) return body;
  const used = usedImageKeys(body.serverId);
  const keys = body.key ? used.filter((key) => key === body.key) : used;
  if (!keys.length) return c.json({ error: "no images to check" }, 404);
  void checkImages(keys);
  return c.json({ check: checkProgress() });
});

const settingsSchema = z.object({
  key: z.string().min(1).max(600),
  policy: z.enum(TAG_POLICIES).nullable().optional(),
  ignored: z.boolean().optional(),
  skip: z.object({ target: z.string().min(1).max(200), skipped: z.boolean() }).optional(),
  prereleases: z.boolean().optional(),
  minAgeMinutes: z.number().int().min(0).max(MAX_AGE_MINUTES).nullable().optional(),
});

/** How one image is checked, on every server that uses it. */
imageRoutes.patch("/settings", async (c) => {
  const body = await parseBody(c, settingsSchema);
  if (body instanceof Response) return body;
  const { key, skip, ...rest } = body;
  const [row] = imageRows([key]);
  if (!row) return c.json({ error: "not found" }, 404);
  const others = row.skipped.filter((target) => target !== skip?.target);
  const skipped = skip?.skipped ? [...others, skip.target].slice(-MAX_SKIPPED) : others;
  const set = { ...rest, ...(skip ? { skipped } : {}) };
  if (Object.keys(set).length) db.update(images).set(set).where(eq(images.key, key)).run();
  const policyChanged = body.policy !== undefined && body.policy !== row.policy;
  const prereleasesChanged = body.prereleases !== undefined && body.prereleases !== row.prereleases;
  if (policyChanged || prereleasesChanged || (row.ignored && body.ignored === false)) void checkImages([key]);
  return c.json({ ok: true });
});

const findService = (id: string) => serviceRows().find((row) => row.container.id === id);

/** Installs the newer build of a service now, even if it is not old enough for an automatic update. */
imageRoutes.post("/:id/update", (c) => {
  const row = findService(c.req.param("id"));
  if (!row) return c.json({ error: "not found" }, 404);
  const error = startUpdate(row);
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

/** Goes back to the settings of DockerUC and the server. Those of the image apply on every server that uses it. */
imageRoutes.post("/:id/reset", (c) => {
  const row = findService(c.req.param("id"));
  if (!row) return c.json({ error: "not found" }, 404);
  const { container, image, update } = row;
  if (update) saveServiceUpdate(container, { autoUpdate: null, backupMode: null });
  if (image) {
    const set = { policy: null, ignored: false, prereleases: false, minAgeMinutes: null, skipped: [] };
    db.update(images).set(set).where(eq(images.key, image.key)).run();
    if (image.policy || image.prereleases || image.ignored) void checkImages([image.key]);
  }
  return c.json({ ok: true });
});

/** Turns automatic updates of a service on or off. Null uses the server's setting. */
imageRoutes.patch("/:id/auto-update", async (c) => {
  const row = findService(c.req.param("id"));
  if (!row) return c.json({ error: "not found" }, 404);
  const body = await parseBody(c, z.object({ enabled: z.boolean().nullable() }));
  if (body instanceof Response) return body;
  saveServiceUpdate(row.container, { autoUpdate: body.enabled });
  return c.json({ ok: true });
});

/** Whether the project is backed up before this service is updated. Null uses the server's setting. */
imageRoutes.patch("/:id/backup-mode", async (c) => {
  const row = findService(c.req.param("id"));
  if (!row) return c.json({ error: "not found" }, 404);
  const body = await parseBody(c, z.object({ mode: z.enum(BACKUP_MODES).nullable() }));
  if (body instanceof Response) return body;
  saveServiceUpdate(row.container, { backupMode: body.mode });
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
