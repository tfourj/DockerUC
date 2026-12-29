import { beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "../src/server/db/client";
import { containers, events, images, servers, serviceUpdates } from "../src/server/db/schema";
import { dueImages, dueRetries, lookUp, nextCheck, notifyFailed } from "../src/server/images/checker";
import { flushGroups } from "../src/server/event-groups";
import { saveInventory } from "../src/server/images/inventory";
import type { Need } from "../src/server/images/service-settings";
import { notifyDueUpdates, notifyUpdates, UPDATES_MAX_MS, UPDATES_QUIET_MS } from "../src/server/images/notify";
import { saveServiceUpdate } from "../src/server/images/updates";
import { imageRows, listImages } from "../src/server/images/view";
import { updatesPerDay } from "../src/server/routes/overview";
import { RegistryError, type RegistryClient } from "../src/server/registry/client";
import { updateSettings } from "../src/server/settings";
import type { InventoryItem } from "../src/shared/images";

const need = (policy: Need["policy"]): Need[] => [{ policy, prereleases: false, minAgeMinutes: 0 }];
const newer = (...tags: string[]) => tags.map((tag) => ({ tag, since: null }));
const OLD = `sha256:${"a".repeat(64)}`;
const NEW = `sha256:${"b".repeat(64)}`;
const KEY = "docker.io/library/nginx:latest";

function item(partial: Partial<InventoryItem> = {}): InventoryItem {
  return {
    project: "web",
    service: "nginx",
    container: "web-nginx-1",
    replicas: 1,
    state: "running",
    image: "nginx",
    imageId: OLD,
    digests: [OLD],
    labels: {},
    env: { NGINX_VERSION: "1.27.3" },
    createdAt: "2026-01-01T00:00:00Z",
    ...partial,
  };
}

let serverId: string;
const report = (items: InventoryItem[]) => saveInventory(serverId, { dockerVersion: "29.0.0", error: "", items });
const eventsOf = (type: string) =>
  db.select().from(events).where(eq(events.serverId, serverId)).all().filter((e) => e.type === type);
/** Pretends the registry was asked. */
const checked = (set: Partial<typeof images.$inferInsert>) =>
  db.update(images).set({ checkedAt: new Date(), ...set }).where(eq(images.key, KEY)).run();

beforeEach(() => {
  flushGroups();
  db.delete(events).run();
  db.delete(images).run();
  db.delete(servers).run();
  serverId = db.insert(servers).values({ name: "nas" }).returning().get().id;
  updateSettings({ groupUpdates: true, showDigests: false });
});

describe("inventory", () => {
  test("images without a version show their tag, or their short digest when turned on", () => {
    const plain = (digest: string) => item({ env: {}, imageId: digest, digests: [digest] });
    const seen = () => {
      report([plain(OLD)]);
      checked({ digest: NEW, digestSince: new Date(0) });
      const [image] = listImages(serverId);
      return [image!.current, image!.latest];
    };
    const updated = () => {
      report([plain(OLD)]);
      flushGroups();
      db.delete(events).run();
      report([plain(NEW)]);
      flushGroups();
      const { current, latest } = eventsOf("image_updated")[0]!.data!;
      return [current, latest];
    };
    expect(seen()).toEqual(["latest", null]);
    expect(updated()).toEqual(["latest", "latest"]);
    updateSettings({ showDigests: true });
    expect(seen()).toEqual(["a".repeat(12), "b".repeat(12)]);
    expect(updated()).toEqual(["a".repeat(12), "b".repeat(12)]);
    // A service can differ from the setting, and a known version always wins.
    saveServiceUpdate({ serverId, project: "web", service: "nginx" }, { showDigest: false });
    expect(seen()).toEqual(["latest", null]);
    updateSettings({ showDigests: false });
    saveServiceUpdate({ serverId, project: "web", service: "nginx" }, { showDigest: true });
    expect(updated()).toEqual(["a".repeat(12), "b".repeat(12)]);
    report([item()]);
    expect(listImages(serverId)[0]!.current).toBe("1.27.3");
  });

  test("adds, changes and removes services", () => {
    report([item(), item({ service: "db", image: "postgres:16" })]);
    expect(listImages(serverId).map((i) => i.service)).toEqual(["db", "nginx"]);
    report([item({ state: "exited" })]);
    expect(listImages(serverId)).toMatchObject([{ service: "nginx", state: "exited", current: "1.27.3" }]);
  });

  test("keeps the last report while Docker is unreachable and tells once", () => {
    report([item()]);
    for (let i = 0; i < 2; i++) saveInventory(serverId, { dockerVersion: "", error: "permission denied", items: [] });
    expect(listImages(serverId).length).toBe(1);
    expect(eventsOf("docker_unreachable").length).toBe(1);
    report([item()]);
    expect(eventsOf("docker_recovered").length).toBe(1);
  });

  test("an update is reported, a switch to another image is not", () => {
    report([item()]);
    report([item({ imageId: NEW, digests: [NEW], env: { NGINX_VERSION: "1.29.0" } })]);
    flushGroups();
    expect(eventsOf("image_updated").map((e) => e.message)).toEqual(["web/nginx on nas went from 1.27.3 to 1.29.0"]);
    report([item({ image: "caddy:2", imageId: OLD, digests: [OLD] })]);
    flushGroups();
    expect(eventsOf("image_updated").length).toBe(1);
  });

  test("the same update on several servers is one event", () => {
    const other = db.insert(servers).values({ name: "pi" }).returning().get().id;
    const after = item({ imageId: NEW, digests: [NEW], env: { NGINX_VERSION: "1.29.0" } });
    for (const id of [serverId, other]) {
      saveInventory(id, { dockerVersion: "29", error: "", items: [item()] });
      saveInventory(id, { dockerVersion: "29", error: "", items: [after] });
    }
    flushGroups();
    const sent = db.select().from(events).where(eq(events.type, "image_updated")).all();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      serverId: null,
      title: "nginx updated on 2 servers",
      message: "nginx on nas and pi went from 1.27.3 to 1.29.0",
      data: { count: 2 },
    });
    expect(updatesPerDay(1)[0]!.updates).toBe(2);
  });

  test("a server that pulled a build newer than the last check is not shown as outdated", () => {
    report([item()]);
    checked({ digest: OLD });
    report([item({ imageId: NEW, digests: [NEW] })]);
    expect(listImages(serverId)[0]!.status).toBe("unknown");
  });
});

describe("Coolify", () => {
  const ID = "m8tsi8bvcx4f7dotlhtidm62";
  const app = (time: string) => item({ project: ID, service: `${ID}-20261228T${time}`, resourceName: "my-app" });

  test("names replace ids in lists and messages unless turned off", () => {
    report([item({ project: ID, resourceName: "website" })]);
    checked({ digest: NEW, version: "1.29.0" });
    expect(listImages(serverId)).toMatchObject([{ project: ID, projectName: "website", serviceName: "nginx" }]);
    notifyUpdates();
    expect(eventsOf("update_available")[0]).toMatchObject({
      message: "website/nginx: 1.27.3 → 1.29.0",
      data: { project: "website" },
    });
    updateSettings({ coolifyNames: false });
    expect(listImages(serverId)).toMatchObject([{ projectName: ID }]);
    updateSettings({ coolifyNames: true });
  });

  test("an app keeps its settings and sent updates when a deployment renames it", () => {
    report([app("100000")]);
    checked({ digest: NEW, version: "1.29.0" });
    saveServiceUpdate({ serverId, project: ID, service: app("100000").service }, { autoUpdate: false, minAgeMinutes: 0 });
    notifyUpdates();
    report([app("100000"), app("110000")]);
    report([app("110000")]);
    report([app("120000")]);
    notifyUpdates();
    expect(eventsOf("update_available")).toHaveLength(1);
    expect(listImages(serverId)).toMatchObject([{ service: app("120000").service, autoUpdate: false, minAgeMinutes: 0 }]);
    expect(db.select().from(serviceUpdates).where(eq(serviceUpdates.serverId, serverId)).all()).toHaveLength(1);
  });
});

describe("update notifications", () => {
  test("each update is sent once and grouped by server", () => {
    report([item(), item({ service: "proxy" })]);
    checked({ digest: NEW, version: "1.29.0" });
    notifyUpdates();
    notifyUpdates();
    const sent = eventsOf("update_available");
    expect(sent.length).toBe(1);
    expect(sent[0]!.title).toBe("2 updates on nas");
    expect(sent[0]!.message).toBe("web/nginx: 1.27.3 → 1.29.0\nweb/proxy: 1.27.3 → 1.29.0");

    checked({ digest: `sha256:${"c".repeat(64)}`, version: "1.29.1" });
    notifyUpdates();
    expect(eventsOf("update_available").length).toBe(2);
  });

  test("a service that was gone for a while does not send its update again", () => {
    report([item()]);
    checked({ digest: NEW, version: "1.29.0" });
    notifyUpdates();
    report([]);
    report([item()]);
    notifyUpdates();
    expect(eventsOf("update_available")).toHaveLength(1);
  });

  test("updates on several servers are one notification with a line per image", () => {
    const other = db.insert(servers).values({ name: "pi" }).returning().get().id;
    const cache = item({ service: "cache", image: "redis:7", env: {} });
    report([item()]);
    saveInventory(other, { dockerVersion: "29", error: "", items: [item(), cache] });
    checked({ digest: NEW, version: "1.29.0" });
    const all = () => db.select().from(events).where(eq(events.type, "update_available")).all();
    notifyUpdates();
    expect(all()).toHaveLength(1);
    expect(all()[0]).toMatchObject({
      serverId: null,
      title: "Update for nginx on 2 servers",
      message: "nginx: 1.27.3 → 1.29.0 (nas, pi)",
      data: { server: "nas, pi", current: "1.27.3", latest: "1.29.0", count: 2 },
    });
    expect((all()[0]!.data as { serverIds: string[] }).serverIds.sort()).toEqual([serverId, other].sort());
  });

  test("new updates wait for more, and are dropped once installed", () => {
    report([item(), item({ service: "proxy" })]);
    checked({ digest: NEW, version: "1.29.0" });
    const start = Date.now();
    notifyDueUpdates(start);
    notifyDueUpdates(start + UPDATES_QUIET_MS - 1);
    expect(eventsOf("update_available")).toHaveLength(0);
    report([item({ imageId: NEW, digests: [NEW] }), item({ service: "proxy" })]);
    notifyDueUpdates(start + UPDATES_QUIET_MS);
    expect(eventsOf("update_available").map((event) => event.message)).toEqual(["web/proxy: 1.27.3 → 1.29.0"]);
    notifyDueUpdates(start + 10 * UPDATES_MAX_MS);
    expect(eventsOf("update_available")).toHaveLength(1);
  });

  test("a steady stream of new updates is not held back forever", () => {
    checked({});
    const start = Date.now();
    const services: InventoryItem[] = [];
    const step = UPDATES_QUIET_MS - 1000;
    for (let at = 0; at < UPDATES_MAX_MS + step; at += step) {
      services.push(item({ service: `s${at}` }));
      report(services);
      checked({ digest: NEW, version: "1.29.0" });
      notifyDueUpdates(start + at);
    }
    expect(eventsOf("update_available")).toHaveLength(1);
    // Leaves nothing waiting for the next test.
    notifyUpdates();
    notifyDueUpdates();
  });

  test("skipped and ignored updates are not sent", () => {
    report([item()]);
    const own = { serverId, project: "web", service: "nginx" };
    checked({ digest: NEW });
    saveServiceUpdate(own, { skipped: [NEW] });
    notifyUpdates();
    saveServiceUpdate(own, { skipped: [], ignored: true });
    notifyUpdates();
    expect(eventsOf("update_available")).toEqual([]);
  });
});

describe("image checks", () => {
  const registry = (digest: string, calls: string[] = []) =>
    ({
      digest: async () => digest,
      meta: async () => {
        calls.push("meta");
        return { labels: {}, env: { NGINX_VERSION: "1.29.0" }, createdAt: null };
      },
      tags: async () => {
        calls.push("tags");
        return ["1.27.3", "1.28.0"];
      },
    }) as unknown as RegistryClient;

  test("reads the version from a server that runs the build, else from the registry", async () => {
    report([item()]);
    const [row] = imageRows([KEY]);
    const calls: string[] = [];
    expect(await lookUp(row!, need("minor"), registry(OLD, calls))).toMatchObject({ version: "1.27.3", newer: [] });
    expect(calls).toEqual([]);
    expect(await lookUp(row!, need("minor"), registry(NEW, calls))).toMatchObject({ digest: NEW, version: "1.29.0" });
    expect(calls).toEqual(["meta"]);
  });

  test("lists tags only for version tags", async () => {
    report([item({ image: "nginx:1.27.3" })]);
    const [row] = imageRows(["docker.io/library/nginx:1.27.3"]);
    expect((await lookUp(row!, need("minor"), registry(OLD))).newer).toMatchObject([{ tag: "1.28.0" }]);
    expect((await lookUp(row!, need("digest"), registry(OLD))).newer).toEqual([]);
  });

  test("looks for a new major version on its own", async () => {
    report([item({ image: "nginx:1.27.3" })]);
    const [row] = imageRows(["docker.io/library/nginx:1.27.3"]);
    const fake = { ...registry(OLD), tags: async () => ["1.27.3", "1.28.0", "2.1.0"] } as unknown as RegistryClient;
    const found = async (...needs: Need[]) => (await lookUp(row!, needs, fake)).newer.map(({ tag }) => tag);
    expect(await found(...need("major"))).toEqual(["1.28.0", "2.1.0"]);
    expect(await found(...need("minor"))).toEqual(["1.28.0"]);
    expect(await found(...need("patch"))).toEqual([]);
    expect(await found(...need("patch"), ...need("major"), ...need("minor"))).toEqual(["1.28.0", "2.1.0"]);
  });

  test("each kind of update is sent once, whichever comes first", () => {
    report([item({ image: "nginx:1" })]);
    const key = "docker.io/library/nginx:1";
    const set = (values: Partial<typeof images.$inferInsert>) =>
      db.update(images).set({ checkedAt: new Date(), ...values }).where(eq(images.key, key)).run();
    set({ digest: OLD, newer: newer("2") });
    notifyUpdates();
    set({ digest: NEW, version: "1.29.0" });
    notifyUpdates();
    notifyUpdates();
    expect(eventsOf("update_available").map((event) => event.message)).toEqual(["web/nginx: 1.27.3 → 1.29.0"]);
    expect(eventsOf("version_available")).toMatchObject([
      { title: "Newer version of nginx on nas", message: "web/nginx: 1 → 2" },
    ]);
    // Once the build is installed, the major version is not sent again.
    report([item({ image: "nginx:1", digests: [NEW], imageId: NEW })]);
    notifyUpdates();
    expect(eventsOf("update_available")).toHaveLength(1);
    expect(eventsOf("version_available")).toHaveLength(1);
    expect(listImages(serverId)[0]!.status).toBe("suggestion");
  });

  test("updates and suggestions found together are two messages, also when not grouped", () => {
    for (const groupUpdates of [true, false]) {
      updateSettings({ groupUpdates });
      db.delete(events).run();
      db.delete(serviceUpdates).run();
      report([item({ image: "nginx:1.27" })]);
      const set = { checkedAt: new Date(), digest: NEW, version: "1.27.4", newer: newer("1.30", "2.0") };
      db.update(images).set(set).where(eq(images.key, "docker.io/library/nginx:1.27")).run();
      notifyUpdates();
      notifyUpdates();
      expect(eventsOf("update_available")).toHaveLength(1);
      expect(eventsOf("version_available").map(({ title }) => title)).toEqual(["2 newer versions on nas"]);
    }
    updateSettings({ groupUpdates: true });
  });

  test("the wait starts when latest moves, and again when it moves once more", async () => {
    report([item()]);
    const built = new Date("2026-01-01T00:00:00Z");
    const fake = (digest: string) =>
      ({
        digest: async () => digest,
        tags: async () => [],
        meta: async () => ({ labels: {}, env: {}, createdAt: built }),
      }) as unknown as RegistryClient;
    const start = Date.now();
    // The build date counts at the first check, there is nothing to compare with.
    const first = await lookUp(imageRows([KEY])[0]!, need("major"), fake(NEW));
    expect(first.digestSince).toEqual(built);
    checked(first);
    expect((await lookUp(imageRows([KEY])[0]!, need("major"), fake(NEW))).digestSince).toEqual(built);
    const moved = await lookUp(imageRows([KEY])[0]!, need("major"), fake(`sha256:${"c".repeat(64)}`));
    expect(moved.digestSince!.getTime()).toBeGreaterThanOrEqual(start);
  });

  test("builds the tag leaves are remembered, until it goes back", async () => {
    report([item()]);
    const [A, B, C] = [OLD, NEW, `sha256:${"c".repeat(64)}`];
    const gone = new Set<string>();
    const look = async (digest: string) => {
      const digests = async (_: unknown, ref: string) => {
        if (gone.has(ref)) throw new RegistryError("not found", 404);
        return ref.startsWith("sha256:") ? ref : digest;
      };
      const fake = { ...registry(digest), digest: digests } as unknown as RegistryClient;
      const day = [{ ...need("major")[0]!, minAgeMinutes: 1440 }];
      checked(await lookUp(imageRows([KEY])[0]!, day, fake));
      return imageRows([KEY])[0]!;
    };
    const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3600_000);
    await look(A);
    checked({ digestSince: hoursAgo(80), digestSeenAt: hoursAgo(56) });
    await look(B);
    checked({ digestSince: hoursAgo(50), digestSeenAt: hoursAgo(26), version: "1.28.0" });
    const row = await look(C);
    expect(row.builds).toMatchObject([
      { digest: B, version: "1.28.0" },
      { digest: A },
    ]);
    expect(row.builds[0]!.seenAt - row.builds[0]!.since).toBeCloseTo(24 * 3600_000, -3);
    updateSettings({ minAgeMinutes: 1440 });
    const offers = () => listImages(serverId)[0]!.offers.map(({ target, status }) => [target, status]);
    expect(offers()).toEqual([[B, "update"], [C, "waiting"]]);
    gone.add(B);
    await look(C);
    expect(offers()).toEqual([[C, "waiting"]]);
    // Going back takes back what came after, and keeps the age.
    const back = await look(A);
    expect(back.builds).toEqual([]);
    expect(back.digestSince!.getTime()).toBeLessThan(hoursAgo(79).getTime());
  });

  test("reads newer versions down to one that is old enough", async () => {
    report([item({ image: "nginx:1.27.3" })]);
    const age: Record<string, number> = { "1.27.4": 90, "1.27.5": 50, "1.27.6": 1, "1.27.7": 0 };
    const fake = {
      digest: async (_: unknown, tag: string) => (tag in age ? tag : OLD),
      meta: async (_: unknown, tag: string) => ({
        ...{ labels: {}, env: {} },
        createdAt: new Date(Date.now() - (age[tag] ?? 0) * 3600_000),
      }),
      tags: async () => ["1.27.3", ...Object.keys(age)],
    } as unknown as RegistryClient;
    const day = [{ ...need("major")[0]!, minAgeMinutes: 1440 }];
    const { newer: found } = await lookUp(imageRows(["docker.io/library/nginx:1.27.3"])[0]!, day, fake);
    expect(found.map(({ tag }) => tag)).toEqual(["1.27.7", "1.27.6", "1.27.5"]);
  });

  test("a waiting update is sent once it is old enough", () => {
    updateSettings({ minAgeMinutes: 1440 });
    report([item()]);
    checked({ digest: NEW, version: "1.29.0", digestSince: new Date() });
    notifyUpdates();
    expect(listImages(serverId)[0]!.status).toBe("waiting");
    expect(eventsOf("update_available").length).toBe(0);
    checked({ digestSince: new Date(Date.now() - 25 * 3600_000) });
    notifyUpdates();
    expect(eventsOf("update_available").length).toBe(1);
  });

  test("finds the version of latest from a tag with the same digest", async () => {
    report([item({ env: {} })]);
    const digests: Record<string, string> = { latest: OLD, "1.29.0-rc.0": NEW, "1.28.4": OLD };
    const fake = {
      digest: async (_repo: unknown, tag: string) => digests[tag],
      tags: async () => Object.keys(digests),
      meta: async () => ({ labels: {}, env: {}, createdAt: null }),
    } as unknown as RegistryClient;
    expect(await lookUp(imageRows([KEY])[0]!, need("major"), fake)).toMatchObject({ version: "1.28.4" });
  });

  test("a tag pinned to a digest still gets newer versions", async () => {
    report([item({ image: `nginx:1.27.3@${OLD}` })]);
    const pinned = "docker.io/library/nginx:1.27.3";
    const remote = await lookUp(imageRows([pinned])[0]!, need("major"), registry(OLD));
    db.update(images).set({ ...remote, newer: newer("1.28.0"), checkedAt: new Date() }).where(eq(images.key, pinned)).run();
    expect(listImages(serverId)[0]).toMatchObject({ status: "suggestion", current: "1.27.3", latest: "1.28.0" });
  });

  test("images are checked together once one is due", () => {
    const at = (minutes: number) => new Date(1_000_000_000 - minutes * 60_000);
    const rows = [
      { key: "a", checkedAt: at(61) },
      { key: "b", checkedAt: at(40) },
      { key: "c", checkedAt: at(5) },
    ];
    expect(dueImages(rows, 60 * 60_000, 1_000_000_000)).toEqual(["a", "b"]);
    expect(dueImages(rows.slice(1), 60 * 60_000, 1_000_000_000)).toEqual([]);
    // The oldest check decides when the next one starts.
    expect(nextCheck(rows, 60 * 60_000)).toEqual(new Date(rows[0]!.checkedAt.getTime() + 60 * 60_000));
    expect(nextCheck([], 60 * 60_000)).toBeNull();
  });

  test("a failed check is repeated soon, until it counts as failing", () => {
    const row = (failures: number, minutes: number) => [
      { key: "a", failures, checkedAt: new Date(1_000_000_000 - minutes * 60_000) },
    ];
    expect(dueRetries(row(0, 999), 4, 1_000_000_000)).toEqual([]);
    expect(dueRetries(row(1, 14), 4, 1_000_000_000)).toEqual([]);
    expect(dueRetries(row(1, 15), 4, 1_000_000_000)).toEqual(["a"]);
    expect(dueRetries(row(3, 179), 4, 1_000_000_000)).toEqual([]);
    expect(dueRetries(row(3, 180), 4, 1_000_000_000)).toEqual(["a"]);
    expect(dueRetries(row(4, 999), 4, 1_000_000_000)).toEqual([]);
  });

  test("a few failures keep the last known state", () => {
    report([item()]);
    checked({ digest: OLD, version: "1.27.3", error: "could not connect", failures: 3 });
    expect(listImages(serverId)[0]!.status).toBe("current");
    checked({ failures: 4 });
    expect(listImages(serverId)[0]!.status).toBe("error");
  });

  test("a registry outage is one notification", () => {
    const all = () => db.select().from(events).where(eq(events.type, "image_check_failed")).all();
    const before = all().length;
    notifyFailed([]);
    notifyFailed(["a", "b"].map((key) => ({ key, error: "could not connect" })));
    expect(all().length).toBe(before + 1);
    expect(all().at(-1)).toMatchObject({ title: "Could not check 2 images", data: { error: "could not connect" } });
  });

  test("unused images disappear with their server", () => {
    report([item()]);
    db.delete(servers).run();
    expect(db.select().from(containers).all()).toEqual([]);
  });
});
