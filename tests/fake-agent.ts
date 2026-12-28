import { expect } from "bun:test";
import type { WSContext } from "hono/ws";
import { agentHub } from "../src/server/agents/hub";
import { challengeMessage, helloMessage } from "../src/server/agents/protocol";
import { createSession, generateEphemeralKey, type SessionCipher } from "../src/server/crypto/session";
import { generateSigningKey, importPublicRaw, signMessage, verifyMessage } from "../src/server/crypto/signing";
import { serverSigningKey } from "../src/server/secrets";

export const info = { version: "1.0.0", protocol: 1, os: "linux", arch: "amd64", hostname: "nas", mode: "docker" };

/** A minimal agent on a fake socket. */
export class FakeAgent {
  frames: (string | Uint8Array)[] = [];
  closed: number | null = null;
  private cipher: SessionCipher | null = null;
  private handlers;
  private ws = {
    send: (data: string | Uint8Array) => void this.frames.push(data),
    close: (code: number) => {
      this.closed ??= code;
    },
  } as unknown as WSContext;

  constructor(
    private key: ReturnType<typeof generateSigningKey>,
    ip = "127.0.0.1",
  ) {
    this.handlers = agentHub.handlers(ip);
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
