import type { KeyObject } from "node:crypto";
import { z } from "zod";
import { verifyMessage } from "../crypto/signing";
import { inventorySchema } from "../../shared/images";

/**
 * Agent wire protocol, version 1. Keep in sync with agent/internal/core/protocol.go.
 *
 * The agent dials BASE_URL/api/agents/ws and both sides prove who they are with two plain text messages:
 *   server -> {type:"challenge", nonce, eph, sig}              sig over challengeMessage()
 *   agent  -> {type:"hello", publicKey, eph, sig}              sig over helloMessage()
 * The agent knows the server's key from its install token, the server knows the agent's key from pairing.
 *
 * Every later message is a binary frame encrypted with the session keys (see ../crypto/session.ts):
 *   agent  -> {type:"enroll", token, info}                     first message of an agent that is not paired yet
 *   server -> {type:"enrolled", agentId, serverName}
 *   agent  -> {type:"status", info}                            first message when paired, then every 30 seconds
 *   server -> {type:"welcome", serverName}
 *   server -> {type:"command", id, command, payload?}
 *   agent  -> {type:"ack", id, ok, error?, result?}
 *   agent  -> {type:"call", id, method, params}                 a question during a command, can be repeated
 *   server -> {type:"reply", id, payload?, error?}
 *   agent  -> {type:"inventory", inventory}                    when connected and after changes
 */
export const PROTOCOL_VERSION = 1;

/**
 * Commands are fixed operations. They never carry a shell command or URL. Those for containers have a payload that names a service or project, and the agent refuses them unless updates or backups
 * were allowed on its machine:
 *   update-container   the image a service already uses and the digest of the build to install
 *   control-container  start, stop or restart
 *   backup-project     the agent then calls "backup-links" for signed links to the storage. Folders that no
 *                      container mounts are refused unless they were allowed on the machine
 *   restore-project    the same, with the builds the backup belongs to
 */
export const COMMAND_TYPES = [
  "update",
  "unpair",
  "ping",
  "refresh",
  "update-container",
  "control-container",
  "backup-project",
  "restore-project",
] as const;
export type CommandType = (typeof COMMAND_TYPES)[number];

export function challengeMessage(nonce: string, eph: string): string {
  return `dockeruc-challenge:v1\n${nonce}\n${eph}`;
}

export function helloMessage(nonce: string, serverEph: string, agentEph: string): string {
  return `dockeruc-hello:v1\n${nonce}\n${serverEph}\n${agentEph}`;
}

export type Hello = z.infer<typeof helloSchema>;

export function verifyHello(publicKey: KeyObject, nonce: string, serverEph: string, hello: Hello): boolean {
  return verifyMessage(publicKey, helloMessage(nonce, serverEph, hello.eph), hello.sig);
}

const rawKey = z.string().min(40).max(64);

export const helloSchema = z.object({
  type: z.literal("hello"),
  publicKey: rawKey,
  eph: rawKey,
  sig: z.string().max(256),
});

export const agentInfoSchema = z.object({
  version: z.string().max(32),
  protocol: z.number().int(),
  os: z.string().max(32),
  arch: z.string().max(32),
  hostname: z.string().max(255),
  mode: z.enum(["binary", "docker"]),
  canUpdate: z.boolean().default(false),
  canControl: z.boolean().default(false),
  canBackup: z.boolean().default(false),
  backupPaths: z.array(z.string().max(500)).max(100).nullable().default(null),
});

export type AgentInfo = z.infer<typeof agentInfoSchema>;

export const agentMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("enroll"), token: z.string().min(20).max(128), info: agentInfoSchema }),
  z.object({ type: z.literal("status"), info: agentInfoSchema }),
  z.object({
    type: z.literal("ack"),
    id: z.string().max(64),
    ok: z.boolean(),
    error: z.string().max(1000).optional(),
    result: z.record(z.string(), z.unknown()).optional(),
  }),
  z.object({
    type: z.literal("call"),
    id: z.string().max(64),
    method: z.string().max(64),
    params: z.record(z.string(), z.unknown()),
  }),
  z.object({ type: z.literal("inventory"), inventory: inventorySchema }),
]);

export type AgentMessage = z.infer<typeof agentMessageSchema>;
