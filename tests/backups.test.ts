import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createCipheriv, randomBytes } from "node:crypto";
import { gzipSync } from "node:zlib";
import { eq } from "drizzle-orm";
import { createEnrollmentToken } from "../src/server/agents/enroll";
import { checkBackups } from "../src/server/backups/jobs";
import { saveStorage } from "../src/server/backups/storage";
import { readBackup, verifyProgress } from "../src/server/backups/verify";
import { generateSigningKey } from "../src/server/crypto/signing";
import { db } from "../src/server/db/client";
import { backups, commands, events, images, servers, settings } from "../src/server/db/schema";
import { saveInventory } from "../src/server/images/inventory";
import { runAutoUpdates, saveServiceUpdate, startUpdate } from "../src/server/images/updates";
import { listImages, serviceRows } from "../src/server/images/view";
import { backupRoutes } from "../src/server/routes/backups";
import { imageRoutes } from "../src/server/routes/images";
import { FakeAgent, info } from "./fake-agent";

const digest = (char: string) => `sha256:${char.repeat(64)}`;
const [OLD, NEW] = [digest("a"), digest("b")];

/** A storage that accepts everything. */
const objects = new Map<string, Buffer>();
let storage: ReturnType<typeof Bun.serve>;
let refuse = false;
let serverId: string;
let agent: FakeAgent;

const report = () =>
  saveInventory(serverId, {
    dockerVersion: "29",
    error: "",
    items: ["app", "db"].map((service) => ({
      project: "web",
      service,
      container: `web-${service}-1`,
      replicas: 1,
      state: "running",
      image: `${service}:1`,
      imageId: OLD,
      digests: [OLD],
      labels: {},
      env: {},
      createdAt: "2026-01-01T00:00:00Z",
    })),
  });
const row = () => serviceRows(serverId).find((r) => r.container.service === "app")!;
const view = () => listImages(serverId).find((i) => i.service === "app")!;
const list = () => db.select().from(backups).all();
const sent = (type: string) => db.select().from(commands).where(eq(commands.type, type)).all();
const eventsOf = (type: string) => db.select().from(events).where(eq(events.type, type)).all();
const mode = (backupMode: "off" | "live" | "stop") => db.update(servers).set({ backupMode }).run();
const post = (body: unknown = {}, method = "POST") => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

function connect(permissions: object) {
  const key = generateSigningKey();
  const token = createEnrollmentToken(serverId).token.split(".")[0];
  new FakeAgent(key, crypto.randomUUID()).hello().send({ type: "enroll", token, info });
  agent = new FakeAgent(key).hello().send({ type: "status", info: { ...info, ...permissions } });
  agent.receive();
}

function links(backupId: string, first = 0, count = 2) {
  agent.send({ type: "call", id: "1", method: "backup-links", params: { backupId, first, count } });
  return agent.receive() as { error?: string; payload?: { key: string; links: string[] } };
}

const done = { sources: [{ kind: "volume", name: "web_data" }], skipped: [], chunks: 1, size: 100 };

/** Plays the agent for one backup and returns its id. */
function finish(result: object = done) {
  const { id, command, payload } = agent.receive();
  expect(command).toBe("backup-project");
  links(payload.id);
  agent.send({ type: "ack", id, ok: true, result });
  return payload.id as string;
}

beforeAll(async () => {
  storage = Bun.serve({
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (refuse) return new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 });
      if (request.method === "PUT") objects.set(pathname, Buffer.from(await request.arrayBuffer()));
      else if (request.method === "DELETE") {
        objects.delete(pathname);
        return new Response(null, { status: 204 });
      }
      const content = objects.get(pathname);
      if (!content) return new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404 });
      return new Response(new Uint8Array(content));
    },
  });
});
afterAll(async () => {
  await storage.stop(true);
  db.delete(settings).where(eq(settings.key, "backup_storage")).run();
  db.delete(backups).run();
});

beforeEach(async () => {
  refuse = false;
  objects.clear();
  db.delete(backups).run();
  db.delete(events).run();
  db.delete(images).run();
  db.delete(servers).run();
  serverId = db.insert(servers).values({ name: "nas" }).returning().get().id;
  connect({ canUpdate: true, canControl: true, canBackup: true });
  report();
  const since = new Date(Date.now() - 3 * 86_400_000);
  db.update(images).set({ checkedAt: new Date(), digestSince: since, digest: NEW }).run();
  const endpoint = `http://localhost:${storage.port}`;
  const values = { endpoint, region: "", bucket: "backups", accessKeyId: "id", keep: 2 };
  expect(await saveStorage({ ...values, secretAccessKey: "very-secret" })).toBeNull();
});

describe("backups", () => {
  test("the storage is tested and its secret stays on the server", async () => {
    const { storage: shown } = (await (await backupRoutes.request("/")).json()) as { storage: { endpoint: string } };
    expect(JSON.stringify(shown)).not.toContain("secret");
    const same = { region: "", bucket: "backups", accessKeyId: "id", keep: 3 };
    expect(await saveStorage({ ...same, endpoint: shown.endpoint })).toBeNull();
    expect(await saveStorage({ ...same, endpoint: "http://localhost:1" })).toBe("Enter the secret access key");
    refuse = true;
    expect(await saveStorage({ ...same, endpoint: shown.endpoint })).toContain("cannot be used");
  });

  test("an update waits for the backup of its project", () => {
    mode("live");
    expect(startUpdate(row())).toBeNull();
    expect(sent("update-container")).toHaveLength(0);
    expect(view()).toMatchObject({ updating: true, busy: "running" });
    expect(startUpdate(serviceRows(serverId).find((r) => r.container.service === "db")!)).toContain("backup");
    finish();
    expect(agent.receive()).toMatchObject({ command: "update-container", payload: { service: "app", digest: NEW } });
    expect(list()[0]).toMatchObject({ status: "done", chunks: 1, size: 100, project: "web", stop: false });
    expect(list()[0]!.images).toContainEqual({ service: "db", image: "db:1", digest: OLD });
  });

  test("a newer version also waits for the backup", () => {
    db.update(images).set({ newer: [{ tag: "2", since: null }] }).run();
    mode("live");
    expect(startUpdate(row(), { tag: "2", digest: NEW })).toBeNull();
    finish();
    expect(agent.receive()).toMatchObject({
      command: "update-container",
      payload: { service: "app", image: "app:1", digest: NEW, tag: "2" },
    });
  });

  test("without a backup there is no update", async () => {
    mode("stop");
    db.update(servers).set({ autoUpdate: true }).run();
    runAutoUpdates();
    const { id, payload } = agent.receive();
    expect(payload).toMatchObject({ stop: "true", folders: "false" });
    agent.send({ type: "ack", id, ok: false, error: "the storage is full" });
    expect(sent("update-container")).toHaveLength(0);
    expect(eventsOf("container_update_failed")[0]!.message).toContain("the storage is full");
    expect(eventsOf("backup_failed")).toHaveLength(0);
    expect(view().updateError).toContain("the storage is full");
  });

  test("a server that does not allow backups is not updated without one", () => {
    agent.end();
    connect({ canUpdate: true });
    report();
    mode("live");
    db.update(servers).set({ autoUpdate: true }).run();
    expect(startUpdate(row())).toContain("not allowed");
    runAutoUpdates();
    runAutoUpdates();
    expect(sent("update-container")).toHaveLength(0);
    expect(eventsOf("container_update_failed").length).toBeGreaterThan(0);
    saveServiceUpdate(row().container, { backupMode: "off" });
    expect(startUpdate(row())).toBeNull();
    expect(sent("update-container")).toHaveLength(1);
  });

  test("links are only signed for the agent's own running backup", async () => {
    const start = { serverId, project: "web", service: "app" };
    expect((await backupRoutes.request("/", post(start))).status).toBe(200);
    expect((await backupRoutes.request("/", post(start))).status).toBe(409);
    const { id, payload } = agent.receive();
    const first = links(payload.id).payload!;
    expect(first.links[0]).toContain("X-Amz-Signature=");
    expect(first.links[0]).not.toContain("very-secret");
    expect(Buffer.from(first.key, "base64url")).toHaveLength(32);
    expect(links("other").error).toContain("does not exist");

    const own = agent;
    const other = db.insert(servers).values({ name: "other" }).returning().get();
    const before = serverId;
    serverId = other.id;
    connect({ canBackup: true });
    expect(links(payload.id).error).toContain("does not exist");
    [agent, serverId] = [own, before];

    agent.send({ type: "ack", id, ok: true, result: done });
    expect(links(payload.id).error).toContain("not running");
  });

  test("restoring sends the versions and pins them", async () => {
    await backupRoutes.request("/", post({ serverId, project: "web", service: "" }));
    const backupId = finish();
    expect((await backupRoutes.request(`/${backupId}/restore`, post())).status).toBe(200);
    const { id, command, payload } = agent.receive();
    expect(command).toBe("restore-project");
    expect(payload).toMatchObject({ project: "web", chunks: "1" });
    expect(JSON.parse(payload.images)).toHaveLength(2);
    // Only what exists is signed, for reading.
    expect(links(backupId, 0, 100).payload!.links).toHaveLength(1);
    expect(view().busy).toBe("restoring");
    expect((await backupRoutes.request(`/${backupId}`, { method: "DELETE" })).status).toBe(409);
    db.update(servers).set({ autoUpdate: true }).run();
    agent.send({ type: "ack", id, ok: true });
    runAutoUpdates();
    expect(sent("update-container")).toHaveLength(0);
    expect(view().updateError).toBeNull();
    expect(list()[0]).toMatchObject({ status: "done", restoreError: null });
    expect(list()[0]!.restoredAt).not.toBeNull();
  });

  test("old backups made before updates are removed, those made by hand stay", async () => {
    await backupRoutes.request("/", post({ serverId, project: "web", service: "" }));
    const manual = finish();
    mode("live");
    for (let i = 0; i < 4; i++) {
      saveServiceUpdate(row().container, { status: null });
      startUpdate(row());
      const id = finish();
      db.update(backups).set({ createdAt: new Date(Date.now() + 1000 * i) }).where(eq(backups.id, id)).run();
      agent.send({ type: "ack", id: agent.receive().id, ok: true, result: {} });
      await Bun.sleep(30);
    }
    expect(list().filter((b) => b.update)).toHaveLength(2);
    expect(list().some((b) => b.id === manual)).toBe(true);
  });

  test("a silent backup fails and its objects are removed", async () => {
    await backupRoutes.request("/", post({ serverId, project: "web", service: "" }));
    const { payload } = agent.receive();
    const [link] = links(payload.id).payload!.links;
    await fetch(link!, { method: "PUT", body: "part" });
    expect(objects.size).toBe(1);
    checkBackups(Date.now() + 3 * 3600_000);
    await Bun.sleep(50);
    expect(list()[0]).toMatchObject({ status: "failed", chunks: 0 });
    expect(objects.size).toBe(0);
    expect(eventsOf("backup_failed")).toHaveLength(1);
  });

  test("a backup is only forgotten once the storage deleted it", async () => {
    await backupRoutes.request("/", post({ serverId, project: "web", service: "" }));
    const id = finish();
    refuse = true;
    expect((await backupRoutes.request(`/${id}`, { method: "DELETE" })).status).toBe(502);
    expect(list()).toHaveLength(1);
    refuse = false;
    expect((await backupRoutes.request(`/${id}`, { method: "DELETE" })).status).toBe(200);
    expect(list()).toHaveLength(0);
  });

  test("backups outlive their server", () => {
    const scope = { serverId, serverName: "nas", project: "x", service: "" };
    db.insert(backups).values({ ...scope, status: "done", path: "p", stop: false, images: [] }).run();
    db.delete(servers).run();
    expect(list()[0]).toMatchObject({ serverId: null, serverName: "nas" });
  });
});

describe("verifying a backup", () => {
  const seal = (key: Buffer, data: Buffer, index: number, last: boolean) => {
    const nonce = randomBytes(12);
    const place = Buffer.alloc(9);
    place.writeUInt32BE(index, 4);
    place[8] = last ? 1 : 0;
    const cipher = createCipheriv("aes-256-gcm", key, nonce).setAAD(place);
    return Buffer.concat([nonce, cipher.update(data), cipher.final(), cipher.getAuthTag()]);
  };

  /** Uploads a backup of 100 kB in two objects. */
  async function upload(zip = gzipSync(randomBytes(50_000).toString("hex")), report: object = {}) {
    await backupRoutes.request("/", post({ serverId, project: "web", service: "" }));
    const { id, payload } = agent.receive();
    const { key, links: targets } = links(payload.id).payload!;
    const parts = [zip.subarray(0, 30_000), zip.subarray(30_000)];
    for (const [i, part] of parts.entries()) {
      const body = seal(Buffer.from(key, "base64url"), part, i, i === 1);
      await fetch(targets[i]!, { method: "PUT", body: new Uint8Array(body) });
    }
    agent.send({ type: "ack", id, ok: true, result: { ...done, chunks: 2, ...report } });
    return payload.id as string;
  }

  async function verify(id: string) {
    expect((await backupRoutes.request(`/${id}/verify`, post())).status).toBe(200);
    expect(verifyProgress(id)).toEqual({ done: 0, total: 2 });
    expect((await backupRoutes.request(`/${id}/verify`, post())).status).toBe(409);
    while (verifyProgress(id)) await Bun.sleep(5);
    return list()[0]!;
  }

  test("reads what the Go agent writes", async () => {
    // Written by backup.Writer with a key of 32 times 7.
    const object = "h515B+zar8P/0qKrH2ywOZIc9IruJ2rkWv1YR9wD1oP4zlkR9v/JC9OQqtx6HCTM85hEREN4YvHPfRYxwFFammol84dNIyhx3g==";
    const read = async () => Buffer.from(object, "base64");
    expect(await readBackup(Buffer.alloc(32, 7), 1, read)).toBe("hello from the agent".length);
    expect(readBackup(Buffer.alloc(32, 8), 1, read)).rejects.toThrow("damaged");
    expect(readBackup(Buffer.alloc(32, 7), 2, read)).rejects.toThrow("damaged");
  });

  test("a complete backup is confirmed with its unpacked size", async () => {
    const id = await upload();
    expect(await verify(id)).toMatchObject({ verifyResult: "ok", verifyError: null, unpackedSize: 100_000 });
    expect(eventsOf("backup_failed")).toHaveLength(0);
  });

  test("missing, swapped and changed parts are found and reported", async () => {
    const id = await upload();
    const [[first, a], [second, b]] = [...objects] as [[string, Buffer], [string, Buffer]];
    objects.set(first, b).set(second, a);
    expect(await verify(id)).toMatchObject({ verifyResult: "damaged" });
    objects.set(first, a).delete(second);
    expect(await verify(id)).toMatchObject({ verifyResult: "damaged", status: "done" });
    expect(list()[0]!.verifyError).toContain("missing");
    expect(eventsOf("backup_failed")).toHaveLength(2);
    objects.set(second, b);
    expect(await verify(id)).toMatchObject({ verifyResult: "ok" });
  });

  /** An archive as the agent writes it, followed by data that does not compress. */
  function archive(entries: Record<string, string>) {
    const all = { ...entries, "0/data": randomBytes(50_000).toString("hex") };
    const parts = Object.entries(all).flatMap(([name, text]) => {
      const header = Buffer.alloc(512);
      header.write(name);
      header.write(Buffer.byteLength(text).toString(8).padStart(11, "0"), 124);
      const body = Buffer.alloc(Math.ceil(Buffer.byteLength(text) / 512) * 512);
      body.write(text);
      return [header, body];
    });
    return gzipSync(Buffer.concat(parts));
  }

  test("compose files are read from the start of a backup", async () => {
    const path = "/srv/web/compose.yml";
    const compose = "services: {app: {image: 'app:1', environment: {PASSWORD: hunter2, ž: hunter2}}}";
    const save = (path: string, text: string) => ({ path, data: Buffer.from(text).toString("base64") });
    const saved = [save(path, compose), save("/srv/web/.env", "KEY=hunter2")];
    const zip = archive({ "sources.json": "[]", "compose.json": JSON.stringify(saved) });
    const id = await upload(zip, { files: [path] });
    expect(list()[0]!.files).toEqual([path]);
    // The rest of the backup is not needed.
    objects.delete([...objects.keys()][1]!);
    const response = await backupRoutes.request(`/${id}/files`);
    const text = await response.text();
    expect(text).not.toContain("hunter2");
    const { files } = JSON.parse(text) as { files: { path: string; content: string | null }[] };
    expect(files.map((file) => file.path)).toEqual([path, "/srv/web/.env"]);
    expect(files[0]!.content).toContain("image: app:1");
    expect(files[1]!.content).toBeNull();
    expect(response.headers.get("cache-control")).toBe("no-store");
    objects.set([...objects.keys()][0]!, randomBytes(100));
    expect((await backupRoutes.request(`/${id}/files`)).status).toBe(502);
  });

  test("backups of older agents have no compose files", async () => {
    const id = await upload(archive({ "sources.json": "[]" }));
    expect(list()[0]!.files).toEqual([]);
    expect((await backupRoutes.request(`/${id}/files`)).status).toBe(404);
  });

  test("compose files alone are kept but not restored", async () => {
    const id = await upload(undefined, { sources: [], files: ["/srv/web/compose.yml"] });
    expect((await backupRoutes.request(`/${id}/restore`, post())).status).toBe(409);
  });

  test("a storage that does not answer does not make it damaged", async () => {
    const id = await upload();
    refuse = true;
    expect(await verify(id)).toMatchObject({ verifyResult: "unknown" });
    expect(eventsOf("backup_failed")).toHaveLength(0);
  });
});

describe("container control", () => {
  test("waits for the agent and needs its permission", async () => {
    const pending = imageRoutes.request(`/${view().id}/control`, post({ action: "stop" }));
    await Bun.sleep(5);
    const { id, command, payload } = agent.receive();
    expect({ command, payload }).toEqual({
      command: "control-container",
      payload: { project: "web", service: "app", action: "stop" },
    });
    agent.send({ type: "ack", id, ok: false, error: "it is busy" });
    expect((await pending).status).toBe(502);
    expect((await imageRoutes.request(`/${view().id}/control`, post({ action: "rm" }))).status).toBe(400);
    agent.end();
    connect({ canUpdate: true });
    expect((await imageRoutes.request(`/${view().id}/control`, post({ action: "stop" }))).status).toBe(409);
  });
});
