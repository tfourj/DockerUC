import { S3Client } from "bun";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client";
import { settings } from "../db/schema";
import { box } from "../secrets";

/** Where backups are stored. Agents never see the credentials, only signed links to single objects. */
const storageSchema = z.object({
  /** Empty for AWS. */
  endpoint: z
    .string()
    .trim()
    .max(300)
    .transform((value) => value.replace(/\/+$/, ""))
    .refine((value) => !value || /^https?:\/\/[^/\s?#@]+$/i.test(value), "Enter a URL like https://s3.example.com"),
  region: z.string().trim().max(64),
  bucket: z.string().trim().min(3).max(63).regex(/^[a-z0-9][a-z0-9.-]*$/i, "Enter the name of the bucket"),
  accessKeyId: z.string().trim().min(1).max(200),
  /** Backups made before updates to keep for each project. */
  keep: z.number().int().min(1).max(100),
});

export const storageInput = storageSchema.extend({
  /** Left out or empty keeps the saved one. */
  secretAccessKey: z.string().trim().max(500).optional(),
});

type Storage = z.infer<typeof storageSchema> & { secretEnc: string };

const KEY = "backup_storage";

export function getStorage(): Storage | null {
  const row = db.select().from(settings).where(eq(settings.key, KEY)).get();
  return row ? (JSON.parse(row.value) as Storage) : null;
}

/** The storage for the UI, without the secret. */
export function publicStorage() {
  const storage = getStorage();
  if (!storage) return null;
  const { secretEnc: _, ...rest } = storage;
  return rest;
}

function clientFor({ endpoint, region, bucket, accessKeyId, secretEnc }: Storage): S3Client {
  const secretAccessKey = box.decrypt(secretEnc);
  const options = { bucket, accessKeyId, secretAccessKey };
  return new S3Client({ ...options, region: region || "us-east-1", ...(endpoint ? { endpoint } : {}) });
}

export function storageClient(): S3Client {
  const storage = getStorage();
  if (!storage) throw new Error("no backup storage is set up");
  return clientFor(storage);
}

function withTimeout<T>(work: Promise<T>, ms = 15_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("the storage did not answer in time")), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/** Writes, reads and deletes a small object. */
async function tryStorage(client: S3Client) {
  const path = `dockeruc/test-${crypto.randomUUID()}`;
  const file = client.file(path);
  await file.write("ok");
  const content = await file.text();
  await file.delete();
  if (content !== "ok") throw new Error("the storage returned something else than was written");
}

/** Saves the storage after a test. Returns why it cannot be used, or null. */
export async function saveStorage(input: z.infer<typeof storageInput>): Promise<string | null> {
  const { secretAccessKey, ...values } = input;
  const saved = getStorage();
  // A saved secret is never sent to another host.
  const kept = saved && saved.endpoint === values.endpoint && saved.accessKeyId === values.accessKeyId;
  const secretEnc = secretAccessKey ? box.encrypt(secretAccessKey) : kept ? saved.secretEnc : null;
  if (!secretEnc) return "Enter the secret access key";
  const storage: Storage = { ...values, secretEnc };
  try {
    await withTimeout(tryStorage(clientFor(storage)));
  } catch (error) {
    const { code, message } = error as { code?: string; message?: string };
    return `The storage cannot be used: ${message || code || "unknown error"}`;
  }
  const value = JSON.stringify(storage);
  db.insert(settings)
    .values({ key: KEY, value })
    .onConflictDoUpdate({ target: settings.key, set: { value, updatedAt: new Date() } })
    .run();
  return null;
}

export function removeStorage() {
  db.delete(settings).where(eq(settings.key, KEY)).run();
}
