import { and, eq, isNull } from "drizzle-orm";
import { db } from "../db/client";
import { agents, enrollmentTokens, servers } from "../db/schema";
import { importPublicRaw } from "../crypto/signing";
import { randomToken, sha256Hex } from "../crypto/secretbox";
import { serverSigningKey } from "../secrets";
import type { AgentInfo } from "./protocol";

export const ENROLLMENT_TTL_MS = 15 * 60 * 1000;

/** Create a one-time enrollment token for a server. Older unused tokens for it are revoked. */
export function createEnrollmentToken(serverId: string, now = new Date()) {
  const token = randomToken(32);
  const expiresAt = new Date(now.getTime() + ENROLLMENT_TTL_MS);
  db.transaction((tx) => {
    tx.delete(enrollmentTokens)
      .where(and(eq(enrollmentTokens.serverId, serverId), isNull(enrollmentTokens.usedAt)))
      .run();
    tx.insert(enrollmentTokens).values({ serverId, tokenHash: sha256Hex(token), expiresAt }).run();
  });
  return { token: installToken(token), expiresAt };
}

/**
 * The install token also carries the server's public key, so an agent refuses anyone else from its first
 * connection on, even over plain HTTP. Agents split it at the dot and only send the first part.
 */
function installToken(secret: string): string {
  return `${secret}.${serverSigningKey().publicKeyRaw}`;
}

export class EnrollmentError extends Error {}

export type EnrollResult = {
  agentId: string;
  serverId: string;
  serverName: string;
  replaced: boolean;
  retried: boolean;
};

/**
 * Redeem a token. A retry from the same key after the token was used succeeds,
 * so an interrupted connection does not strand the installer.
 */
export function redeemEnrollment(token: string, publicKey: string, info: AgentInfo, now = new Date()): EnrollResult {
  try {
    importPublicRaw(publicKey);
  } catch {
    throw new EnrollmentError("invalid agent key");
  }
  return db.transaction((tx) => {
    const row = tx.select().from(enrollmentTokens).where(eq(enrollmentTokens.tokenHash, sha256Hex(token))).get();
    if (!row || row.expiresAt.getTime() < now.getTime()) throw new EnrollmentError("invalid or expired token");
    const server = tx.select().from(servers).where(eq(servers.id, row.serverId)).get();
    if (!server) throw new EnrollmentError("server no longer exists");
    const existing = tx.select().from(agents).where(eq(agents.serverId, server.id)).get();
    const result = (agentId: string, replaced: boolean, retried: boolean): EnrollResult => ({
      agentId,
      serverId: server.id,
      serverName: server.name,
      replaced,
      retried,
    });

    if (row.usedAt) {
      if (existing && existing.publicKey === publicKey) return result(existing.id, false, true);
      throw new EnrollmentError("token already used");
    }

    tx.update(enrollmentTokens).set({ usedAt: now }).where(eq(enrollmentTokens.id, row.id)).run();
    if (existing) tx.delete(agents).where(eq(agents.id, existing.id)).run();
    const agent = tx
      .insert(agents)
      .values({
        serverId: server.id,
        publicKey,
        version: info.version,
        os: info.os,
        arch: info.arch,
        hostname: info.hostname,
        mode: info.mode,
        canUpdate: info.canUpdate,
        canControl: info.canControl,
        canBackup: info.canBackup,
        // Re-pairing keeps the previous agent's choice.
        autoUpdate: existing?.autoUpdate ?? true,
        enrolledAt: now,
      })
      .returning()
      .get();
    return result(agent.id, !!existing, false);
  });
}
