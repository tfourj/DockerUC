import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  type KeyObject,
} from "node:crypto";

/**
 * End-to-end encryption of one agent connection, inside TLS or on its own over plain HTTP.
 *
 * Both sides send a fresh X25519 key, signed with their long-lived Ed25519 key. The shared secret gives one
 * AES-256-GCM key per direction:
 *
 *   keys = HKDF-SHA256(X25519, salt = SHA256(nonce \n serverEph \n agentEph), info = "dockeruc-session-v1", 64 bytes)
 *   first 32 bytes: agent to server, last 32 bytes: server to agent
 *
 * The 12-byte IV is the big-endian message number of its direction. It is never sent, so a dropped, repeated or
 * reordered message fails to open. Keep in sync with agent/internal/core/session.go.
 */
const INFO = "dockeruc-session-v1";
const TAG_BYTES = 16;

export type EphemeralKey = { privateKey: KeyObject; publicKeyRaw: string };

export function generateEphemeralKey(): EphemeralKey {
  const { privateKey, publicKey } = generateKeyPairSync("x25519");
  return { privateKey, publicKeyRaw: publicKey.export({ format: "jwk" }).x! };
}

function importPublic(raw: string): KeyObject {
  const bytes = Buffer.from(raw, "base64url");
  if (bytes.length !== 32) throw new Error("X25519 public key must be 32 bytes");
  return createPublicKey({ key: { kty: "OKP", crv: "X25519", x: bytes.toString("base64url") }, format: "jwk" });
}

function iv(counter: number): Buffer {
  const out = Buffer.alloc(12);
  out.writeBigUInt64BE(BigInt(counter), 4);
  return out;
}

export class SessionCipher {
  private sent = 0;
  private received = 0;

  constructor(private sendKey: Buffer, private receiveKey: Buffer) {}

  encrypt(plaintext: string): Buffer {
    const cipher = createCipheriv("aes-256-gcm", this.sendKey, iv(this.sent++));
    return Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final(), cipher.getAuthTag()]);
  }

  /** Throws when the message was changed or is not the next one. */
  decrypt(data: Uint8Array): string {
    const raw = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    if (raw.length < TAG_BYTES) throw new Error("message too short");
    const decipher = createDecipheriv("aes-256-gcm", this.receiveKey, iv(this.received++));
    decipher.setAuthTag(raw.subarray(raw.length - TAG_BYTES));
    const body = raw.subarray(0, raw.length - TAG_BYTES);
    return Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
  }
}

export type SessionInput = { privateKey: KeyObject; peer: string; nonce: string; serverEph: string; agentEph: string };

export function createSession(role: "server" | "agent", input: SessionInput): SessionCipher {
  const shared = diffieHellman({ privateKey: input.privateKey, publicKey: importPublic(input.peer) });
  const salt = createHash("sha256").update(`${input.nonce}\n${input.serverEph}\n${input.agentEph}`).digest();
  const keys = Buffer.from(hkdfSync("sha256", shared, salt, INFO, 64));
  const [toServer, toAgent] = [keys.subarray(0, 32), keys.subarray(32)];
  return role === "server" ? new SessionCipher(toAgent, toServer) : new SessionCipher(toServer, toAgent);
}
