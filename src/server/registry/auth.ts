import { eq } from "drizzle-orm";
import { db } from "../db/client";
import { registries } from "../db/schema";
import { box } from "../secrets";
import type { RegistryAuth } from "./client";

/** Saved sign-in of a registry, decrypted for a request to that host. */
export function registryAuth(host: string): RegistryAuth | null {
  const row = db.select().from(registries).where(eq(registries.host, host)).get();
  if (!row) return null;
  const password = row.passwordEnc ? box.decrypt(row.passwordEnc) : null;
  return { username: row.username, password, insecure: row.insecure };
}
