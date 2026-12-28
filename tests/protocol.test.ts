import { describe, expect, test } from "bun:test";
import { agentMessageSchema, challengeMessage, helloMessage, verifyHello } from "../src/server/agents/protocol";
import { createSession, generateEphemeralKey } from "../src/server/crypto/session";
import { generateSigningKey, signMessage } from "../src/server/crypto/signing";

function sessions() {
  const [server, agent] = [generateEphemeralKey(), generateEphemeralKey()];
  const shared = { nonce: "n1", serverEph: server.publicKeyRaw, agentEph: agent.publicKeyRaw };
  return {
    server: createSession("server", { ...shared, privateKey: server.privateKey, peer: agent.publicKeyRaw }),
    agent: createSession("agent", { ...shared, privateKey: agent.privateKey, peer: server.publicKeyRaw }),
  };
}

describe("handshake", () => {
  test("a hello is bound to the nonce and both session keys", () => {
    const agent = generateSigningKey();
    const sig = signMessage(agent.privateKey, helloMessage("n1", "s1", "a1"));
    const hello = { type: "hello" as const, publicKey: agent.publicKeyRaw, eph: "a1", sig };
    expect(verifyHello(agent.publicKey, "n1", "s1", hello)).toBe(true);
    expect(verifyHello(agent.publicKey, "n2", "s1", hello)).toBe(false);
    expect(verifyHello(agent.publicKey, "n1", "s2", hello)).toBe(false);
    expect(verifyHello(agent.publicKey, "n1", "s1", { ...hello, eph: "a2" })).toBe(false);
    expect(verifyHello(generateSigningKey().publicKey, "n1", "s1", hello)).toBe(false);
  });

  test("the signed messages of both sides differ", () => {
    expect(challengeMessage("n1", "e1")).not.toBe(helloMessage("n1", "e1", ""));
  });
});

describe("session encryption", () => {
  test("both directions round trip", () => {
    const { server, agent } = sessions();
    for (const text of ["one", "zwei ü", ""]) {
      expect(server.decrypt(agent.encrypt(text))).toBe(text);
      expect(agent.decrypt(server.encrypt(text))).toBe(text);
    }
  });

  test("changed, repeated and reordered messages do not open", () => {
    const changed = sessions();
    const frame = changed.agent.encrypt("hello");
    frame[0]! ^= 1;
    expect(() => changed.server.decrypt(frame)).toThrow();

    const repeated = sessions();
    const first = repeated.agent.encrypt("hello");
    repeated.server.decrypt(first);
    expect(() => repeated.server.decrypt(first)).toThrow();

    const reordered = sessions();
    reordered.agent.encrypt("dropped");
    expect(() => reordered.server.decrypt(reordered.agent.encrypt("second"))).toThrow();
  });

  test("a message cannot be sent back to its sender or read by another session", () => {
    const { agent } = sessions();
    expect(() => agent.decrypt(agent.encrypt("hello"))).toThrow();
    expect(() => sessions().server.decrypt(agent.encrypt("hello"))).toThrow();
  });
});

describe("agent messages", () => {
  test("rejects unknown messages and broken inventories", () => {
    expect(agentMessageSchema.safeParse({ type: "shell", cmd: "id" }).success).toBe(false);
    const inventory = { dockerVersion: "29.0.0", items: [{ service: "" }] };
    expect(agentMessageSchema.safeParse({ type: "inventory", inventory }).success).toBe(false);
  });
});
