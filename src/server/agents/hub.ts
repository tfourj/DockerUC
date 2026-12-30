import { and, eq, gt, inArray } from "drizzle-orm";
import type { WSContext, WSEvents } from "hono/ws";
import { db } from "../db/client";
import { agents, commands, containers, servers } from "../db/schema";
import { randomToken } from "../crypto/secretbox";
import { createSession, generateEphemeralKey, type EphemeralKey, type SessionCipher } from "../crypto/session";
import { importPublicRaw, signMessage } from "../crypto/signing";
import { emitEvent } from "../events";
import { createLogger } from "../logger";
import { serverSigningKey } from "../secrets";
import type { Inventory } from "../../shared/images";
import { isAgentImage } from "./compatibility";
import { EnrollmentError, redeemEnrollment } from "./enroll";
import {
  agentMessageSchema,
  challengeMessage,
  helloSchema,
  PROTOCOL_VERSION,
  verifyHello,
  type AgentInfo,
  type AgentMessage,
  type CommandType,
} from "./protocol";
import { dropAgentEvent, queueAgentEvent } from "./agent-events";

const log = createLogger("agents");

const HELLO_TIMEOUT_MS = 10_000;
const DISCONNECT_GRACE_MS = 90_000;
/** Agents take longer to come back when DockerUC itself was gone, since they try less often by then. */
const RESTART_GRACE_MS = 5 * 60_000;
type Conn = {
  ws: WSContext;
  nonce: string;
  eph: EphemeralKey;
  ip: string;
  /** Set once the agent proved it holds this key. Everything after that is encrypted. */
  publicKey: string | null;
  cipher: SessionCipher | null;
  agentId: string | null;
  helloTimer: ReturnType<typeof setTimeout> | null;
};

const enrollAttempts = new Map<string, { count: number; resetAt: number }>();

/** Ten pairing attempts per address and minute. */
export function enrollRateLimited(ip: string, now = Date.now()): boolean {
  for (const [key, entry] of enrollAttempts) if (entry.resetAt < now) enrollAttempts.delete(key);
  const entry = enrollAttempts.get(ip);
  if (!entry) {
    enrollAttempts.set(ip, { count: 1, resetAt: now + 60_000 });
    return false;
  }
  entry.count++;
  return entry.count > 10;
}

export type CommandRow = typeof commands.$inferSelect;
export type AckResult = { ok: boolean; error?: string; result?: Record<string, unknown>; timedOut?: boolean };
type SendOptions = { ttlMs?: number; payload?: Record<string, string> };
type AckHook = (command: CommandRow, ack: AckResult) => void;
type InventoryHook = (agent: AgentRow, inventory: Inventory) => void;
/** Answers a question an agent has during a command. What it throws is sent as the error. */
type CallHandler = (agent: AgentRow, params: Record<string, unknown>) => unknown;
type AgentRow = typeof agents.$inferSelect;

/** Whether the agent is listed among the images of its server, which then reports its updates too. */
function runsAgentImage(serverId: string): boolean {
  const rows = db.select({ image: containers.image }).from(containers).where(eq(containers.serverId, serverId)).all();
  return rows.some(({ image }) => isAgentImage(image));
}

/** Commands whose failures are logged where they are handled. */
const REPORTED = ["update", "update-container", "backup-project", "restore-project"];

function serverName(serverId: string, fallback?: string | null) {
  const server = db.select({ name: servers.name }).from(servers).where(eq(servers.id, serverId)).get();
  return server?.name ?? fallback ?? "server";
}

function markServer(serverId: string, online: boolean, at = new Date()) {
  db.update(servers)
    .set(online ? { online: true, lastSeenAt: at } : { online: false })
    .where(eq(servers.id, serverId))
    .run();
}

class AgentHub {
  private sessions = new Map<string, Conn>();
  private waiters = new Map<string, ((ack: AckResult) => void)[]>();
  private disconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private ackHooks: AckHook[] = [];
  private connectHooks: ((agentId: string) => void)[] = [];
  private inventoryHooks: InventoryHook[] = [];
  private callHandlers = new Map<string, CallHandler>();

  /** Marks every agent offline on startup. Those that come back were not gone, so only the others are reported. */
  reset() {
    for (const agent of db.select().from(agents).where(eq(agents.disconnectNotified, false)).all()) {
      this.reportUnlessBack(agent.id, RESTART_GRACE_MS);
    }
    db.update(agents).set({ connected: false }).run();
    db.update(servers).set({ online: false }).run();
  }

  onAck(hook: AckHook) {
    this.ackHooks.push(hook);
  }

  onConnect(hook: (agentId: string) => void) {
    this.connectHooks.push(hook);
  }

  onInventory(hook: InventoryHook) {
    this.inventoryHooks.push(hook);
  }

  onCall(method: string, handler: CallHandler) {
    this.callHandlers.set(method, handler);
  }

  isConnected(agentId: string) {
    return this.sessions.has(agentId);
  }

  handlers(ip: string): WSEvents {
    const conn: Conn = {
      ws: null as unknown as WSContext,
      nonce: randomToken(24),
      eph: generateEphemeralKey(),
      ip,
      publicKey: null,
      cipher: null,
      agentId: null,
      helloTimer: null,
    };
    return {
      onOpen: (_evt, ws) => {
        conn.ws = ws;
        const { nonce, eph } = conn;
        const sig = signMessage(serverSigningKey().privateKey, challengeMessage(nonce, eph.publicKeyRaw));
        const challenge = { type: "challenge", protocol: PROTOCOL_VERSION, nonce, eph: eph.publicKeyRaw, sig };
        ws.send(JSON.stringify(challenge));
        // Covers the whole handshake, up to the first encrypted message.
        conn.helloTimer = setTimeout(() => ws.close(4408, "hello timeout"), HELLO_TIMEOUT_MS);
      },
      onMessage: (evt, ws) => {
        conn.ws = ws;
        if (!conn.cipher) return this.handleHello(conn, evt.data);
        let msg: AgentMessage;
        try {
          if (typeof evt.data === "string") throw new Error("expected an encrypted message");
          msg = agentMessageSchema.parse(JSON.parse(conn.cipher.decrypt(new Uint8Array(evt.data as ArrayBuffer))));
        } catch (error) {
          log.warn("invalid agent message", { agentId: conn.agentId, ip: conn.ip, error });
          ws.close(4400, "invalid message");
          return;
        }
        if (!conn.agentId) {
          if (msg.type === "enroll") this.handleEnroll(conn, msg);
          else if (msg.type === "status") this.handleConnect(conn, msg.info);
          else ws.close(4401, "not authenticated");
        } else if (msg.type === "ack") this.handleAck(conn.agentId, msg);
        else if (msg.type === "status") this.handleStatus(conn.agentId, msg.info);
        else if (msg.type === "inventory") this.handleInventory(conn.agentId, msg.inventory);
        else if (msg.type === "call") this.handleCall(conn, msg);
      },
      onClose: () => this.handleClose(conn),
    };
  }

  private write(conn: Conn, message: Record<string, unknown>) {
    if (conn.cipher) conn.ws.send(new Uint8Array(conn.cipher.encrypt(JSON.stringify(message))));
  }

  /** Checks that the agent holds the key it names and switches the connection to encrypted messages. */
  private handleHello(conn: Conn, data: unknown) {
    try {
      const hello = helloSchema.parse(JSON.parse(String(data)));
      const serverEph = conn.eph.publicKeyRaw;
      if (!verifyHello(importPublicRaw(hello.publicKey), conn.nonce, serverEph, hello)) {
        throw new Error("signature rejected");
      }
      conn.cipher = createSession("server", {
        privateKey: conn.eph.privateKey,
        peer: hello.eph,
        nonce: conn.nonce,
        serverEph,
        agentEph: hello.eph,
      });
      conn.publicKey = hello.publicKey;
    } catch (error) {
      log.warn("agent handshake rejected", { ip: conn.ip, error });
      conn.ws.close(4401, "handshake rejected");
    }
  }

  /** Pairs a new agent with its one-time token. The agent connects again afterwards. */
  private handleEnroll(conn: Conn, msg: Extract<AgentMessage, { type: "enroll" }>) {
    const reject = (error: string) => {
      this.write(conn, { type: "rejected", error });
      conn.ws.close(4403, "pairing rejected");
    };
    if (enrollRateLimited(conn.ip)) {
      log.warn("enrollment rejected", { ip: conn.ip, reason: "too many attempts" });
      return reject("too many attempts, try again in a minute");
    }
    try {
      const result = redeemEnrollment(msg.token, conn.publicKey!, msg.info);
      const { agentId, serverId, serverName: name, retried } = result;
      log.info("agent enrolled", { server: name, agentId, ip: conn.ip, retried });
      if (!retried) {
        emitEvent({
          type: "agent_enrolled",
          serverId,
          title: `${name} paired`,
          message: `Agent on ${msg.info.hostname} paired with ${name} (v${msg.info.version})`,
          data: { server: name, version: msg.info.version },
        });
      }
      this.write(conn, { type: "enrolled", agentId, serverName: name });
    } catch (error) {
      if (!(error instanceof EnrollmentError)) log.error("enrollment failed", { error });
      else log.warn("enrollment rejected", { ip: conn.ip, reason: error.message });
      reject(error instanceof EnrollmentError ? error.message : "enrollment failed");
    }
  }

  private handleConnect(conn: Conn, info: AgentInfo) {
    const agent = db.select().from(agents).where(eq(agents.publicKey, conn.publicKey!)).get();
    if (!agent) {
      log.warn("connection from unknown agent", { ip: conn.ip, hostname: info.hostname });
      conn.ws.close(4404, "unknown agent, pair again");
      return;
    }
    if (conn.helloTimer) clearTimeout(conn.helloTimer);
    conn.agentId = agent.id;

    const previous = this.sessions.get(agent.id);
    this.sessions.set(agent.id, conn);
    if (previous) previous.ws.close(4000, "replaced by new connection");

    const name = serverName(agent.serverId, info.hostname);
    const versionChanged = !!agent.version && agent.version !== info.version;
    this.saveInfo(agent.id, info, {
      connected: true,
      disconnectNotified: false,
      ...(versionChanged ? { updateStatus: "updated", lastUpdateError: null } : {}),
    });
    markServer(agent.serverId, true);

    const pendingDisconnect = this.disconnectTimers.get(agent.id);
    if (pendingDisconnect) {
      clearTimeout(pendingDisconnect);
      this.disconnectTimers.delete(agent.id);
    }
    // Only news when the agent was reported as disconnected before.
    if (agent.disconnectNotified && !dropAgentEvent("agent_disconnected", agent.id)) {
      queueAgentEvent("agent_connected", {
        agentId: agent.id,
        serverId: agent.serverId,
        server: name,
        version: info.version,
        title: `${name} connected`,
        message: `Agent on ${name} connected (v${info.version})`,
        data: { server: name, version: info.version },
      });
    }
    if (versionChanged) {
      queueAgentEvent("agent_updated", {
        agentId: agent.id,
        serverId: agent.serverId,
        server: name,
        title: `${name} updated`,
        message: `Agent on ${name} updated from v${agent.version} to v${info.version}`,
        version: info.version,
        coveredBy: info.mode === "docker" && runsAgentImage(agent.serverId) ? "image_updated" : undefined,
        data: { server: name, version: info.version, previousVersion: agent.version },
      });
    }

    this.write(conn, { type: "welcome", serverName: name });
    log.info("agent connected", { agentId: agent.id, server: name, version: info.version, ip: conn.ip });
    this.flushPending(agent.id);
    for (const hook of this.connectHooks) {
      try {
        hook(agent.id);
      } catch (error) {
        log.error("connect hook failed", { error });
      }
    }
  }

  private saveInfo(agentId: string, info: AgentInfo, extra: Partial<typeof agents.$inferInsert> = {}) {
    db.update(agents)
      .set({
        version: info.version,
        os: info.os,
        arch: info.arch,
        hostname: info.hostname,
        mode: info.mode,
        canUpdate: info.canUpdate,
        canControl: info.canControl,
        canBackup: info.canBackup,
        backupPaths: info.backupPaths,
        lastSeenAt: new Date(),
        ...extra,
      })
      .where(eq(agents.id, agentId))
      .run();
  }

  private handleStatus(agentId: string, info: AgentInfo) {
    this.saveInfo(agentId, info);
    const agent = db.select().from(agents).where(eq(agents.id, agentId)).get();
    if (agent) markServer(agent.serverId, true);
  }

  private handleInventory(agentId: string, inventory: Inventory) {
    const agent = db.select().from(agents).where(eq(agents.id, agentId)).get();
    if (!agent) return;
    for (const hook of this.inventoryHooks) {
      try {
        hook(agent, inventory);
      } catch (error) {
        log.error("inventory hook failed", { error });
      }
    }
  }

  private handleCall(conn: Conn, { id, method, params }: Extract<AgentMessage, { type: "call" }>) {
    const agent = db.select().from(agents).where(eq(agents.id, conn.agentId!)).get();
    const handler = this.callHandlers.get(method);
    try {
      if (!agent || !handler) throw new Error(`unsupported call "${method}"`);
      this.write(conn, { type: "reply", id, payload: handler(agent, params) });
    } catch (error) {
      log.warn("agent call failed", { agentId: conn.agentId, method, error });
      this.write(conn, { type: "reply", id, error: error instanceof Error ? error.message : "call failed" });
    }
  }

  private handleAck(agentId: string, msg: Extract<AgentMessage, { type: "ack" }>) {
    const row = db
      .select()
      .from(commands)
      .where(and(eq(commands.id, msg.id), eq(commands.agentId, agentId)))
      .get();
    if (!row) return;
    if (!msg.ok && !REPORTED.includes(row.type)) {
      log.warn("agent command failed", { agentId, command: row.type, error: msg.error });
    }
    const ack: AckResult = { ok: msg.ok, error: msg.error, result: msg.result };
    const updated = db
      .update(commands)
      .set({ status: msg.ok ? "acked" : "failed", ackedAt: new Date(), error: msg.error ?? null })
      .where(eq(commands.id, row.id))
      .returning()
      .get();
    const waiting = this.waiters.get(row.id) ?? [];
    this.waiters.delete(row.id);
    for (const resolve of waiting) resolve(ack);
    for (const hook of this.ackHooks) {
      try {
        hook(updated, ack);
      } catch (error) {
        log.error("ack hook failed", { error });
      }
    }
  }

  private handleClose(conn: Conn) {
    if (conn.helloTimer) clearTimeout(conn.helloTimer);
    const agentId = conn.agentId;
    if (!agentId || this.sessions.get(agentId) !== conn) return;
    this.sessions.delete(agentId);
    const row = db
      .update(agents)
      .set({ connected: false, lastSeenAt: new Date() })
      .where(eq(agents.id, agentId))
      .returning()
      .get();
    log.warn("agent disconnected", { agentId, server: row && serverName(row.serverId, row.hostname) });
    if (!row) return;
    markServer(row.serverId, false);
    if (!row.disconnectNotified) this.reportUnlessBack(agentId, DISCONNECT_GRACE_MS);
  }

  /** Reports an agent as disconnected if it does not return in time. */
  private reportUnlessBack(agentId: string, graceMs: number) {
    const timer = setTimeout(() => {
      this.disconnectTimers.delete(agentId);
      if (this.sessions.has(agentId)) return;
      const agent = db.select().from(agents).where(eq(agents.id, agentId)).get();
      if (!agent) return;
      const name = serverName(agent.serverId, agent.hostname);
      db.update(agents).set({ disconnectNotified: true }).where(eq(agents.id, agentId)).run();
      queueAgentEvent("agent_disconnected", {
        agentId,
        serverId: agent.serverId,
        server: name,
        version: agent.version,
        title: `${name} disconnected`,
        message: `Agent on ${name} lost its connection`,
        data: { server: name, version: agent.version },
      });
    }, graceMs);
    this.disconnectTimers.set(agentId, timer);
  }

  /** Queue a command. It is delivered now if the agent is connected, otherwise on reconnect until it expires. */
  send(agentId: string, type: CommandType, opts: SendOptions = {}): CommandRow {
    const expiresAt = new Date(Date.now() + (opts.ttlMs ?? 60_000));
    const row = db.insert(commands).values({ agentId, type, payload: opts.payload, expiresAt }).returning().get();
    const conn = this.sessions.get(agentId);
    if (conn) this.push(conn, row);
    return row;
  }

  /** Wait for a command's answer. Several callers can wait on the same command. */
  waitForAck(commandId: string, timeoutMs: number): Promise<AckResult> {
    return new Promise((resolve) => {
      const done = (ack: AckResult) => {
        clearTimeout(timer);
        resolve(ack);
      };
      const timer = setTimeout(() => {
        const rest = (this.waiters.get(commandId) ?? []).filter((w) => w !== done);
        if (rest.length) this.waiters.set(commandId, rest);
        else this.waiters.delete(commandId);
        resolve({ ok: false, error: "agent did not respond in time", timedOut: true });
      }, timeoutMs);
      this.waiters.set(commandId, [...(this.waiters.get(commandId) ?? []), done]);
    });
  }

  async sendAndWait(
    agentId: string,
    type: CommandType,
    timeoutMs = 15_000,
    payload?: Record<string, string>,
  ): Promise<AckResult> {
    if (!this.isConnected(agentId)) return { ok: false, error: "agent is not connected" };
    const row = this.send(agentId, type, { ttlMs: timeoutMs, payload });
    return this.waitForAck(row.id, timeoutMs);
  }

  disconnect(agentId: string, reason = "unpaired") {
    const conn = this.sessions.get(agentId);
    this.sessions.delete(agentId);
    conn?.ws.close(4403, reason);
  }

  private push(conn: Conn, row: CommandRow) {
    const payload = row.payload ? { payload: row.payload } : {};
    this.write(conn, { type: "command", id: row.id, command: row.type, ...payload });
    db.update(commands)
      .set({ status: row.status === "pending" ? "sent" : row.status, sentAt: new Date(), attempts: row.attempts + 1 })
      .where(eq(commands.id, row.id))
      .run();
  }

  private flushPending(agentId: string) {
    const conn = this.sessions.get(agentId);
    if (!conn) return;
    const pending = db
      .select()
      .from(commands)
      .where(
        and(
          eq(commands.agentId, agentId),
          inArray(commands.status, ["pending", "sent"]),
          gt(commands.expiresAt, new Date()),
        ),
      )
      .all();
    for (const row of pending) this.push(conn, row);
  }
}

export const agentHub = new AgentHub();
