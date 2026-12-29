import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";
import { AGENT_IMAGE, checkForAgentUpdates } from "../src/server/agents/releases";
import { db } from "../src/server/db/client";
import { images, servers } from "../src/server/db/schema";
import { checkImages } from "../src/server/images/checker";
import { saveInventory } from "../src/server/images/inventory";
import { RegistryClient } from "../src/server/registry/client";

const KEY = `${AGENT_IMAGE}:latest`;
const OTHER = "docker.io/library/nginx:1";
const OLD = `sha256:${"a".repeat(64)}`;
const realFetch = globalThis.fetch;
const digest = spyOn(RegistryClient.prototype, "digest");
let version = "";

beforeEach(() => {
  db.delete(images).run();
  db.delete(servers).run();
  // A failed look up of an image still counts as a check.
  digest.mockRejectedValue(new Error("offline"));
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes("/releases?")) return Response.json(version ? [{ tag_name: `agent-v${version}` }] : []);
    if (url.endsWith("agent-release.json")) return Response.json({ version, protocol_version: 1 });
    return new Response(null, { status: 404 });
  }) as typeof fetch;
  const serverId = db.insert(servers).values({ name: "nas" }).returning().get().id;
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
  await checkForAgentUpdates();
  await checkImages([], "manual");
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
