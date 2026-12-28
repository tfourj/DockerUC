import { beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { createEnrollmentToken } from "../src/server/agents/enroll";
import { agentHub } from "../src/server/agents/hub";
import { generateSigningKey } from "../src/server/crypto/signing";
import { db } from "../src/server/db/client";
import { agents, servers } from "../src/server/db/schema";
import { FakeAgent, info } from "./fake-agent";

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
