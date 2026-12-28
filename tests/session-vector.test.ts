import { expect, test } from "bun:test";
import { createPrivateKey, createPublicKey } from "node:crypto";
import { createSession } from "../src/server/crypto/session";

function fixedKey(byte: number) {
  const der = Buffer.concat([Buffer.from("302e020100300506032b656e04220420", "hex"), Buffer.alloc(32, byte)]);
  const privateKey = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
  return { privateKey, raw: createPublicKey(privateKey).export({ format: "jwk" }).x! };
}

// The same values are in agent/internal/core/session_test.go, so both sides derive the same keys.
test("session keys match the Go agent", () => {
  const [server, agent] = [fixedKey(1), fixedKey(2)];
  const shared = { nonce: "nonce", serverEph: server.raw, agentEph: agent.raw };
  const toServer = createSession("agent", { ...shared, privateKey: agent.privateKey, peer: server.raw });
  const toAgent = createSession("server", { ...shared, privateKey: server.privateKey, peer: agent.raw });
  expect(toServer.encrypt("hello").toString("hex")).toBe("142266eef9db6fd7ec7e9fdf46fe8d92c1f05c8263");
  expect(toAgent.encrypt("hello").toString("hex")).toBe("c7dce5ef83e35cabbdb79a42ca3af3d2bf01452807");
});
