import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { db } from "../db/client";
import { images, registries } from "../db/schema";
import { checkImages } from "../images/checker";
import { imageRows, usedImageKeys } from "../images/view";
import { createLogger } from "../logger";
import { RegistryClient } from "../registry/client";
import { box } from "../secrets";
import { isRegistryHost, normalizeRegistry } from "../../shared/images";
import { compareNames } from "../../shared/sort";
import { errorMessage, parseBody } from "./util";

const log = createLogger("registry");

export const registryRoutes = new Hono();

type RegistryRow = typeof registries.$inferSelect;

function serialize({ passwordEnc, ...row }: RegistryRow) {
  return { ...row, hasPassword: passwordEnc !== null };
}

const input = z.object({
  host: z
    .string()
    .trim()
    .max(255)
    .transform((value) => normalizeRegistry(value.replace(/^https?:\/\//i, "").replace(/\/.*$/, "")))
    .refine(isRegistryHost, "Enter a host like ghcr.io or registry.example.com:5000"),
  username: z.string().trim().max(255).nullable().default(null),
  /** Left out or empty keeps the saved password. */
  password: z.string().max(4000).optional(),
  insecure: z.boolean().default(false),
});

/** Images of a registry are checked again right away with the new sign-in. */
function recheck(host: string) {
  const keys = imageRows(usedImageKeys())
    .filter((row) => row.registry === host)
    .map((row) => row.key);
  if (!keys.length) return;
  db.update(images).set({ failures: 0 }).where(eq(images.registry, host)).run();
  void checkImages(keys, "settings");
}

const hostTaken = (host: string, exceptId?: string) => {
  const row = db.select().from(registries).where(eq(registries.host, host)).get();
  return !!row && row.id !== exceptId;
};

registryRoutes.get("/", (c) => {
  const rows = db.select().from(registries).all();
  return c.json({ registries: rows.sort((a, b) => compareNames(a.host, b.host)).map(serialize) });
});

registryRoutes.post("/", async (c) => {
  const body = await parseBody(c, input);
  if (body instanceof Response) return body;
  const { password, ...values } = body;
  if (hostTaken(values.host)) return c.json({ error: `${values.host} is already added` }, 409);
  const passwordEnc = password ? box.encrypt(password) : null;
  const row = db.insert(registries).values({ ...values, passwordEnc }).returning().get();
  recheck(row.host);
  return c.json({ registry: serialize(row) }, 201);
});

/** Tries a sign-in without saving it. With `id`, an empty password stands for the saved one. */
registryRoutes.post("/test", async (c) => {
  const body = await parseBody(c, input.extend({ id: z.string().max(64).optional() }));
  if (body instanceof Response) return body;
  const { id, host, username, insecure } = body;
  const saved = id ? db.select().from(registries).where(eq(registries.id, id)).get() : undefined;
  // A saved password is never sent to another host.
  const kept = saved?.host === host && saved.passwordEnc ? box.decrypt(saved.passwordEnc) : null;
  const password = body.password || kept;
  if (!password) return c.json({ error: "enter a password or access token" }, 400);
  try {
    const signedIn = await new RegistryClient(() => ({ username, password, insecure })).signIn(host);
    return c.json({ signedIn });
  } catch (error) {
    log.warn("registry sign-in failed", { host, error: errorMessage(error) });
    return c.json({ error: `Sign-in failed: ${errorMessage(error)}` }, 422);
  }
});

registryRoutes.put("/:id", async (c) => {
  const existing = db.select().from(registries).where(eq(registries.id, c.req.param("id"))).get();
  if (!existing) return c.json({ error: "not found" }, 404);
  const body = await parseBody(c, input);
  if (body instanceof Response) return body;
  const { password, ...values } = body;
  if (hostTaken(values.host, existing.id)) return c.json({ error: `${values.host} is already added` }, 409);
  // A saved password is never sent to another host.
  const kept = values.host === existing.host ? existing.passwordEnc : null;
  const passwordEnc = password ? box.encrypt(password) : kept;
  const row = db
    .update(registries)
    .set({ ...values, passwordEnc, updatedAt: new Date() })
    .where(eq(registries.id, existing.id))
    .returning()
    .get();
  recheck(row.host);
  return c.json({ registry: serialize(row) });
});

registryRoutes.delete("/:id", (c) => {
  db.delete(registries).where(eq(registries.id, c.req.param("id"))).run();
  return c.json({ ok: true });
});
