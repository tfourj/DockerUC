import { beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "../src/server/db/client";
import { agents, servers } from "../src/server/db/schema";
import { createEnrollmentToken, EnrollmentError, redeemEnrollment } from "../src/server/agents/enroll";
import { generateSigningKey } from "../src/server/crypto/signing";
import { serverSigningKey } from "../src/server/secrets";
import { sha256Hex } from "../src/server/crypto/secretbox";
import { enrollmentTokens } from "../src/server/db/schema";

const info = {
  version: "1.0.0",
  protocol: 1,
  os: "linux",
  arch: "amd64",
  hostname: "nas",
  canUpdate: false,
  canControl: false,
  canBackup: false,
  backupPaths: null,
  mode: "binary" as const,
};
const newKey = () => generateSigningKey().publicKeyRaw;
/** Agents send the token without the server key behind the dot. */
const newToken = (serverId: string, now?: Date) => createEnrollmentToken(serverId, now).token.split(".")[0]!;
let serverId: string;

beforeEach(() => {
  serverId = db.insert(servers).values({ name: `server-${crypto.randomUUID()}` }).returning().get().id;
});

describe("agent enrollment", () => {
  test("a token pairs one agent and can be retried with the same key only", () => {
    const token = newToken(serverId);
    const key = newKey();
    const first = redeemEnrollment(token, key, info);
    expect(first.serverId).toBe(serverId);
    expect(first.retried).toBe(false);

    const retry = redeemEnrollment(token, key, info);
    expect(retry.agentId).toBe(first.agentId);
    expect(retry.retried).toBe(true);

    expect(() => redeemEnrollment(token, newKey(), info)).toThrow(EnrollmentError);
  });

  test("install tokens carry the server key", () => {
    const [, serverKey] = createEnrollmentToken(serverId).token.split(".");
    expect(serverKey).toBe(serverSigningKey().publicKeyRaw);
  });

  test("stores only the token hash", () => {
    const token = newToken(serverId);
    const row = db.select().from(enrollmentTokens).where(eq(enrollmentTokens.serverId, serverId)).get()!;
    expect(row.tokenHash).toBe(sha256Hex(token));
    expect(JSON.stringify(row)).not.toContain(token);
  });

  test("expired and unknown tokens are rejected", () => {
    const token = newToken(serverId, new Date(Date.now() - 60 * 60_000));
    expect(() => redeemEnrollment(token, newKey(), info)).toThrow("invalid or expired");
    expect(() => redeemEnrollment("x".repeat(43), newKey(), info)).toThrow(EnrollmentError);
  });

  test("a new token revokes the previous one and re-pairing replaces the agent", () => {
    const old = newToken(serverId);
    const fresh = newToken(serverId);
    expect(() => redeemEnrollment(old, newKey(), info)).toThrow(EnrollmentError);

    const firstAgent = redeemEnrollment(fresh, newKey(), info);
    const secondAgent = redeemEnrollment(newToken(serverId), newKey(), info);
    expect(secondAgent.replaced).toBe(true);
    expect(secondAgent.agentId).not.toBe(firstAgent.agentId);
    expect(db.select().from(agents).where(eq(agents.serverId, serverId)).all().length).toBe(1);
  });

  test("rejects malformed keys", () => {
    const token = newToken(serverId);
    expect(() => redeemEnrollment(token, "not-a-key", info)).toThrow(EnrollmentError);
  });
});

describe("automatic updates", () => {
  test("are on for new agents and kept when a server is paired again", () => {
    const first = redeemEnrollment(newToken(serverId), newKey(), info);
    const row = () => db.select().from(agents).where(eq(agents.serverId, serverId)).get()!;
    expect(row().autoUpdate).toBe(true);

    db.update(agents).set({ autoUpdate: false }).where(eq(agents.id, first.agentId)).run();
    redeemEnrollment(newToken(serverId), newKey(), info);
    expect(row().autoUpdate).toBe(false);
  });
});
