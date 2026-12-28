import { beforeEach, describe, expect, test } from "bun:test";
import type { WSContext } from "hono/ws";
import { eq } from "drizzle-orm";
import { createEnrollmentToken } from "../src/server/agents/enroll";
import { agentHub } from "../src/server/agents/hub";
import { challengeMessage, helloMessage } from "../src/server/agents/protocol";
import { createSession, generateEphemeralKey, type SessionCipher } from "../src/server/crypto/session";
import { generateSigningKey, importPublicRaw, signMessage, verifyMessage } from "../src/server/crypto/signing";
import { db } from "../src/server/db/client";
import { agents, servers } from "../src/server/db/schema";
import { serverSigningKey } from "../src/server/secrets";

const info = { version: "1.0.0", protocol: 1, os: "linux", arch: "amd64", hostname: "nas", mode: "docker" };

/** A minimal agent on a fake socket. */
class FakeAgent {
  frames: (string | Uint8Array)[] = [];
  closed: number | null = null;
  private cipher: SessionCipher | null = null;
  private handlers = agentHub.handlers("127.0.0.1");
  private ws = {
    send: (data: string | Uint8Array) => void this.frames.push(data),
    close: (code: number) => {
      this.closed ??= code;
    },
  } as unknown as WSContext;

  constructor(private key: ReturnType<typeof generateSigningKey>) {
    this.handlers.onOpen!(new Event("open"), this.ws);
  }

  raw(data: unknown) {
    this.handlers.onMessage!({ data } as never, this.ws);
  }

  hello(signer = this.key) {
    const challenge = JSON.parse(this.frames.shift() as string);
    const { nonce, eph: serverEph, sig } = challenge;
    const serverKey = importPublicRaw(serverSigningKey().publicKeyRaw);
    expect(verifyMessage(serverKey, challengeMessage(nonce, serverEph), sig)).toBe(true);
    const eph = generateEphemeralKey();
    const agentEph = eph.publicKeyRaw;
    this.cipher = createSession("agent", { privateKey: eph.privateKey, peer: serverEph, nonce, serverEph, agentEph });
    const signature = signMessage(signer.privateKey, helloMessage(nonce, serverEph, agentEph));
    this.raw(JSON.stringify({ type: "hello", publicKey: this.key.publicKeyRaw, eph: agentEph, sig: signature }));
    return this;
  }

  send(message: unknown) {
    this.raw(this.cipher!.encrypt(JSON.stringify(message)));
    return this;
  }

  receive() {
    return JSON.parse(this.cipher!.decrypt(this.frames.shift() as Uint8Array));
  }

  end() {
    this.handlers.onClose!({} as never, this.ws);
  }
}

let serverId: string;
beforeEach(() => {
  serverId = db.insert(servers).values({ name: "nas" }).returning().get().id;
});

const pair = () => {
  const key = generateSigningKey();
  const token = createEnrollmentToken(serverId).token.split(".")[0];
  const agent = new FakeAgent(key).hello().send({ type: "enroll", token, info });
  return { key, agent, reply: agent.receive() };
};

describe("agent connections", () => {
  test("pair, connect and take commands", async () => {
    const { key, reply, agent: first } = pair();
    expect(reply).toMatchObject({ type: "enrolled", serverName: "nas" });
    first.end();

    const agent = new FakeAgent(key).hello().send({ type: "status", info });
    expect(agent.receive()).toEqual({ type: "welcome", serverName: "nas" });
    expect(db.select().from(servers).where(eq(servers.id, serverId)).get()!.online).toBe(true);

    const answer = agentHub.sendAndWait(reply.agentId, "refresh", 1000);
    const command = agent.receive();
    expect(command).toMatchObject({ type: "command", command: "refresh" });
    agent.send({ type: "ack", id: command.id, ok: true });
    expect((await answer).ok).toBe(true);

    agent.end();
    expect(agentHub.isConnected(reply.agentId)).toBe(false);
    db.delete(agents).where(eq(agents.id, reply.agentId)).run();
  });

  test("refuses a key the agent does not hold", () => {
    const { key } = pair();
    const agent = new FakeAgent(key).hello(generateSigningKey());
    expect(agent.closed).toBe(4401);
  });

  test("refuses unknown agents, wrong tokens and plain messages", () => {
    const unknown = new FakeAgent(generateSigningKey()).hello().send({ type: "status", info });
    expect(unknown.closed).toBe(4404);

    const wrong = new FakeAgent(generateSigningKey()).hello();
    wrong.send({ type: "enroll", token: "x".repeat(43), info });
    expect(wrong.receive()).toEqual({ type: "rejected", error: "invalid or expired token" });
    expect(wrong.closed).toBe(4403);

    const plain = new FakeAgent(generateSigningKey()).hello();
    plain.raw(JSON.stringify({ type: "status", info }));
    expect(plain.closed).toBe(4400);
  });
});
