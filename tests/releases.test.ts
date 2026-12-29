import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";
import { AGENT_IMAGE, running, SERVER_IMAGE } from "../src/server/agents/compatibility";
import { checkAgentUpdateNow, checkForAgentUpdates } from "../src/server/agents/releases";
import { db } from "../src/server/db/client";
import { agents, commands, containers, events, images, servers } from "../src/server/db/schema";
import { runAutoUpdates, startUpdate } from "../src/server/images/updates";
import { serviceRows } from "../src/server/images/view";
import { flushGroups } from "../src/server/event-groups";
import { checkImages } from "../src/server/images/checker";
import { saveInventory } from "../src/server/images/inventory";
import { createEnrollmentToken } from "../src/server/agents/enroll";
import { serializeAgent } from "../src/server/agents/serialize";
import { generateSigningKey } from "../src/server/crypto/signing";
import { RegistryClient } from "../src/server/registry/client";
import { FakeAgent, info } from "./fake-agent";

const KEY = `${AGENT_IMAGE}:latest`;
const OTHER = "docker.io/library/nginx:1";
const OLD = `sha256:${"a".repeat(64)}`;
const realFetch = globalThis.fetch;
const digest = spyOn(RegistryClient.prototype, "digest");
let version = "";
let needed: string | undefined;
let serverId: string;

beforeEach(() => {
  db.delete(images).run();
  db.delete(servers).run();
  // A failed look up of an image still counts as a check.
  digest.mockRejectedValue(new Error("offline"));
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes("/releases?")) return Response.json(version ? [{ tag_name: `agent-v${version}` }] : []);
    if (url.endsWith("agent-release.json")) {
      return Response.json({ version, protocol_version: 1, min_server_version: needed });
    }
    return new Response(null, { status: 404 });
  }) as typeof fetch;
  serverId = db.insert(servers).values({ name: "nas" }).returning().get().id;
  const items = [KEY, "nginx:1"].map((image, i) => ({
    project: "p",
    service: `s${i}`,
    container: `c${i}`,
    replicas: 1,
    state: "running",
    image,
    imageId: OLD,
    digests: [OLD],
    labels: {},
    env: {},
    createdAt: "",
  }));
  saveInventory(serverId, { dockerVersion: "29", error: "", items });
  reset();
});
afterEach(async () => {
  // Other tests expect no release.
  version = "";
  needed = undefined;
  running.version = null;
  await checkForAgentUpdates();
  await checkImages([], "manual");
  // Agent events wait to be grouped, and would end up in those of other tests.
  flushGroups();
  db.delete(events).run();
  digest.mockRestore();
  globalThis.fetch = realFetch;
});

const LONG_AGO = new Date(0);
/** Images that were checked before are left alone by the check of new ones. */
const reset = () => db.update(images).set({ checkedAt: LONG_AGO }).run();
const checkedAt = (key: string) => db.select().from(images).where(eq(images.key, key)).get()!.checkedAt!.getTime();

/** Whether the image was looked up since the last call. */
async function looked(key: string) {
  await checkImages([], "manual");
  const looked = checkedAt(key) > 0;
  reset();
  return looked;
}

test("the agent image is checked with a new agent release, or when asked", async () => {
  version = "9.0.0";
  await checkForAgentUpdates();
  expect(await looked(KEY)).toBe(true);
  await checkForAgentUpdates();
  expect(await looked(KEY)).toBe(false);
  version = "9.0.1";
  await checkForAgentUpdates();
  expect(await looked(KEY)).toBe(true);
  await checkForAgentUpdates({ now: true });
  await checkImages([], "manual");
  expect(checkedAt(OTHER)).toBe(0);
  expect(await looked(KEY)).toBe(true);
});

/** Pairs an agent, which gets a newer image and may install it by itself. */
function pair(mode: "docker" | "binary") {
  const key = generateSigningKey();
  const token = createEnrollmentToken(serverId).token.split(".")[0];
  new FakeAgent(key, crypto.randomUUID()).hello().send({ type: "enroll", token, info: { ...info, mode } });
  new FakeAgent(key).hello().send({ type: "status", info: { ...info, mode, canUpdate: true, canControl: true } });
  db.update(servers).set({ autoUpdate: true }).run();
}
const offerImage = (offered: string) => {
  const build = { digest: `sha256:${"b".repeat(64)}`, version: offered, digestSince: LONG_AGO, checkedAt: new Date() };
  db.update(images).set(build).where(eq(images.key, KEY)).run();
};
const sent = (type: string) => db.select().from(commands).where(eq(commands.type, type)).all().length;
const agent = () => db.select().from(agents).where(eq(agents.serverId, serverId)).get()!;
const agentService = () => serviceRows(serverId).find(({ container }) => container.image === KEY)!;

test("a binary agent waits until DockerUC is new enough", async () => {
  pair("binary");
  running.version = "8.0.0";
  [version, needed] = ["9.0.0", "8.1.0"];
  await checkForAgentUpdates();
  expect(sent("update")).toBe(0);
  expect(serializeAgent(agent())).toMatchObject({ updateAvailable: true, needsServer: "8.1.0" });
  expect(await checkAgentUpdateNow(agent().id)).toEqual({ ok: false, error: "update DockerUC to v8.1.0 first" });
  running.version = "8.1.0";
  await checkForAgentUpdates();
  expect(sent("update")).toBe(1);
  expect(serializeAgent(agent())!.needsServer).toBeNull();
});

test("releases without a needed version, and builds of main, are not held back", async () => {
  pair("binary");
  running.version = "8.0.0";
  version = "9.0.0";
  await checkForAgentUpdates();
  expect(sent("update")).toBe(1);
  running.version = null;
  needed = "8.1.0";
  await checkForAgentUpdates();
  expect(serializeAgent(agent())!.needsServer).toBeNull();
});

test("the image of an agent waits for its release and for DockerUC", async () => {
  pair("docker");
  running.version = "8.0.0";
  offerImage("9.0.0");
  // The image is out before the release that says what it needs.
  runAutoUpdates();
  expect(sent("update-container")).toBe(0);
  [version, needed] = ["9.0.0", "8.1.0"];
  await checkForAgentUpdates();
  await checkImages([], "manual");
  offerImage("9.0.0");
  runAutoUpdates();
  expect(sent("update-container")).toBe(0);
  expect(startUpdate(agentService())).toBe("update DockerUC to v8.1.0 first");
  running.version = "8.1.0";
  runAutoUpdates();
  expect(sent("update-container")).toBe(1);
});

test("the image of DockerUC is checked while agents wait for it", async () => {
  const key = `${SERVER_IMAGE}:latest`;
  db.update(images).set({ key }).where(eq(images.key, OTHER)).run();
  db.update(containers).set({ imageKey: key, image: key }).where(eq(containers.imageKey, OTHER)).run();
  running.version = "8.0.0";
  [version, needed] = ["9.0.0", "8.1.0"];
  await checkForAgentUpdates();
  expect(await looked(key)).toBe(true);
  // Once the new version is known, the usual checks are enough.
  db.update(images).set({ version: "8.1.0" }).where(eq(images.key, key)).run();
  await checkForAgentUpdates();
  expect(await looked(key)).toBe(false);
});

test("an updated agent container is marked as covered by its image", () => {
  const key = generateSigningKey();
  const token = createEnrollmentToken(serverId).token.split(".")[0];
  new FakeAgent(key, crypto.randomUUID()).hello().send({ type: "enroll", token, info });
  const connect = (set: object) => new FakeAgent(key).hello().send({ type: "status", info: { ...info, ...set } });
  const covered = () => {
    flushGroups();
    const found = db.select().from(events).where(eq(events.type, "agent_updated")).all();
    return found.map(({ data }) => data?.coveredBy);
  };
  connect({ version: "1.0.1" });
  expect(covered()).toEqual(["image_updated"]);
  // A binary agent has no image that reports it.
  connect({ version: "1.0.2", mode: "binary" });
  expect(covered()).toEqual(["image_updated", undefined]);
});
