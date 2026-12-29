import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "../src/server/db/client";
import { images, servers, settingsGroups } from "../src/server/db/schema";
import { checkImages } from "../src/server/images/checker";
import { saveInventory } from "../src/server/images/inventory";
import { imageNeeds } from "../src/server/images/service-settings";
import { listImages } from "../src/server/images/view";
import { RegistryClient } from "../src/server/registry/client";
import { groupRoutes } from "../src/server/routes/groups";
import { imageRoutes } from "../src/server/routes/images";

const [OLD, NEW] = ["a", "b"].map((char) => `sha256:${char.repeat(64)}`) as [string, string];
const KEY = "docker.io/library/nginx:1.27.3";
let nas: string;
let vps: string;

const json = (method: string, body: unknown = {}) => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});
const nginx = (serverId: string) => listImages(serverId)[0]!;
const change = (id: string, body: object) => imageRoutes.request(`/${id}/settings`, json("PATCH", body));
async function create(body: object) {
  const response = await groupRoutes.request("/", json("POST", { services: [], ...body }));
  expect(response.status).toBe(200);
  return ((await response.json()) as { group: { id: string } }).group.id;
}

const digest = spyOn(RegistryClient.prototype, "digest").mockRejectedValue(new Error("offline"));
afterAll(() => digest.mockRestore());

beforeEach(async () => {
  await checkImages([], "manual");
  db.delete(settingsGroups).run();
  db.delete(images).run();
  db.delete(servers).run();
  [nas, vps] = ["nas", "vps"].map((name) => {
    const { id } = db.insert(servers).values({ name }).returning().get();
    const service = { project: "web", service: "nginx", container: "nginx", replicas: 1, state: "running" };
    const image = { image: "nginx:1.27.3", imageId: OLD, digests: [OLD], labels: {}, env: {}, createdAt: "" };
    saveInventory(id, { dockerVersion: "29", error: "", items: [{ ...service, ...image }] });
    return id;
  }) as [string, string];
  const newer = ["1.27.5", "1.29.0", "2.0.0"].map((tag) => ({ tag, since: 0 }));
  db.update(images).set({ checkedAt: new Date(), digest: OLD, newer }).run();
});

describe("settings of the same image on two servers", () => {
  test("are separate", async () => {
    await change(nginx(nas).id, { policy: "patch", minAgeMinutes: 30 });
    expect(nginx(nas)).toMatchObject({ policy: "patch", minAgeMinutes: 30, latest: "1.27.5" });
    expect(nginx(vps)).toMatchObject({ policy: null, minAgeMinutes: null, latest: "1.29.0" });
    await change(nginx(nas).id, { ignored: true });
    expect([nginx(nas).status, nginx(vps).status]).toEqual(["ignored", "suggestion"]);
    // It is still looked up for the other one.
    expect(imageNeeds().get(KEY)).toMatchObject([{ policy: "major", prereleases: false }]);
    await change(nginx(vps).id, { ignored: true });
    expect(imageNeeds().size).toBe(0);
  });

  test("skipping counts for one", async () => {
    await change(nginx(nas).id, { skip: { target: "tag:1.29.0", skipped: true } });
    expect([nginx(nas).latest, nginx(vps).latest]).toEqual(["2.0.0", "1.29.0"]);
    await change(nginx(nas).id, { skip: { target: "tag:1.29.0", skipped: false } });
    expect(nginx(nas).latest).toBe("1.29.0");
  });

  test("a setting that needs other versions has the image looked up again", async () => {
    const row = () => db.select().from(images).where(eq(images.key, KEY)).get()!;
    await change(nginx(nas).id, { minAgeMinutes: 5 });
    await checkImages([], "manual");
    expect(row().failures).toBe(0);
    await change(nginx(nas).id, { prereleases: true });
    await checkImages([], "manual");
    expect(row().failures).toBe(1);
  });
});

describe("groups", () => {
  test("services share the settings and get their own back when they leave", async () => {
    await change(nginx(nas).id, { minAgeMinutes: 5 });
    const services = [nginx(nas).id, nginx(vps).id];
    const id = await create({ name: "Web", policy: "minor", autoUpdate: true, services });
    const shared = { policy: "minor", autoUpdate: true, minAgeMinutes: null, group: { id, name: "Web" } };
    expect([nginx(nas), nginx(vps)]).toMatchObject([shared, shared]);

    // From the image menu, a change is for all of them.
    await change(nginx(nas).id, { minAgeMinutes: 60 });
    expect(nginx(vps).minAgeMinutes).toBe(60);
    await change(nginx(nas).id, { skip: { target: "tag:1.29.0", skipped: true } });
    expect(nginx(vps).latest).toBe("1.29.0");
    expect((await imageRoutes.request(`/${nginx(nas).id}/reset`, { method: "POST" })).status).toBe(409);

    await change(nginx(nas).id, { groupId: null });
    expect(nginx(nas)).toMatchObject({ group: null, minAgeMinutes: 5, policy: null });
    expect((await groupRoutes.request(`/${id}`, { method: "DELETE" })).status).toBe(200);
    expect(nginx(vps)).toMatchObject({ group: null, minAgeMinutes: null });
  });

  test("members and settings can be changed, names are unique", async () => {
    const id = await create({ name: "Web", services: [nginx(nas).id] });
    const other = await create({ name: "Other" });
    const put = (groupId: string, body: object) => groupRoutes.request(`/${groupId}`, json("PUT", body));
    expect((await put(id, { name: "web", ignored: true, services: [nginx(vps).id] })).status).toBe(200);
    expect([nginx(nas).group, nginx(vps).group]).toEqual([null, { id, name: "web" }]);
    expect(nginx(vps).status).toBe("ignored");
    // A service is in one group at most.
    await put(other, { name: "Other", services: [nginx(vps).id] });
    expect(nginx(vps).group?.name).toBe("Other");
    expect((await put(other, { name: "WEB", services: [] })).status).toBe(409);
    expect((await put("x", { name: "x", services: [] })).status).toBe(404);
    expect((await groupRoutes.request("/", json("POST", { name: " ", services: [] }))).status).toBe(400);
    expect((await change(nginx(nas).id, { groupId: "x" })).status).toBe(404);
  });

  test("a new build is offered with the age of the group", async () => {
    db.update(images).set({ digest: NEW, digestSince: new Date(Date.now() - 3600_000) }).run();
    expect(nginx(nas).status).toBe("waiting");
    await create({ name: "Fast", minAgeMinutes: 30, services: [nginx(nas).id] });
    expect([nginx(nas).status, nginx(vps).status]).toEqual(["update", "waiting"]);
  });
});
