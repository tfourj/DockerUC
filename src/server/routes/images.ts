import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { db } from "../db/client";
import { images } from "../db/schema";
import { checkImages, checkProgress } from "../images/checker";
import { imageRows, listImages, usedImageKeys } from "../images/view";
import { MAX_AGE_DAYS, TAG_POLICIES } from "../../shared/images";
import { parseBody } from "./util";

export const imageRoutes = new Hono();

imageRoutes.get("/", (c) => c.json({ images: listImages(), check: checkProgress() }));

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
  skippedTarget: z.string().max(200).nullable().optional(),
  prereleases: z.boolean().optional(),
  minAgeDays: z.number().int().min(0).max(MAX_AGE_DAYS).nullable().optional(),
});

/** How one image is checked, on every server that uses it. */
imageRoutes.patch("/settings", async (c) => {
  const body = await parseBody(c, settingsSchema);
  if (body instanceof Response) return body;
  const { key, ...set } = body;
  const [row] = imageRows([key]);
  if (!row) return c.json({ error: "not found" }, 404);
  if (Object.keys(set).length) db.update(images).set(set).where(eq(images.key, key)).run();
  const policyChanged = body.policy !== undefined && body.policy !== row.policy;
  const prereleasesChanged = body.prereleases !== undefined && body.prereleases !== row.prereleases;
  if (policyChanged || prereleasesChanged || (row.ignored && body.ignored === false)) void checkImages([key]);
  return c.json({ ok: true });
});
