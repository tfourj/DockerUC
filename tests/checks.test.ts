import { afterAll, beforeEach, expect, spyOn, test } from "bun:test";
import { db } from "../src/server/db/client";
import { checkRuns, images, servers } from "../src/server/db/schema";
import { checkImages } from "../src/server/images/checker";
import { saveInventory } from "../src/server/images/inventory";
import { saveServiceUpdate } from "../src/server/images/updates";
import { pruneHistory } from "../src/server/maintenance";
import { RegistryClient, RegistryError } from "../src/server/registry/client";
import { checkRoutes } from "../src/server/routes/checks";
import type { ChecksResponse } from "../src/web/lib/types";

const sha = (char: string) => `sha256:${char.repeat(64)}`;
const current = new Map<string, string>();
const digest = spyOn(RegistryClient.prototype, "digest").mockImplementation(async ({ repository }) => {
  const found = current.get(repository);
  if (!found) throw new RegistryError(`${repository} not found`, 404);
  return found;
});
const meta = spyOn(RegistryClient.prototype, "meta").mockResolvedValue({ labels: {}, env: {}, createdAt: null });
const tags = spyOn(RegistryClient.prototype, "tags").mockResolvedValue([]);
afterAll(() => [digest, meta, tags].forEach((mock) => mock.mockRestore()));

let serverId: string;
const KEYS = ["good", "bad", "quiet"].map((name) => `registry.invalid/${name}:latest`);
const load = async () => (await (await checkRoutes.request("/")).json()) as ChecksResponse;

beforeEach(async () => {
  await checkImages([], "manual");
  for (const table of [images, servers, checkRuns]) db.delete(table).run();
  serverId = db.insert(servers).values({ name: "nas" }).returning().get().id;
  const item = (service: string, image: string, digests = [sha("a")]) => ({
    ...{ project: "web", service, container: service, replicas: 1, state: "running", image },
    ...{ imageId: sha("a"), digests, labels: {}, env: {}, createdAt: "" },
  });
  const items = [
    ...["good", "bad", "quiet"].map((name) => item(name, `registry.invalid/${name}`)),
    item("own", "own:1", []),
  ];
  saveInventory(serverId, { dockerVersion: "29", error: "", items });
  saveServiceUpdate({ serverId, project: "web", service: "quiet" }, { ignored: true });
  current.clear();
  current.set("good", sha("a"));
});

test("a run keeps what was looked up, what is new and what failed", async () => {
  await checkImages(KEYS, "manual");
  current.set("good", sha("b"));
  await checkImages(KEYS, "schedule");
  const { runs, images: checked, unchecked, check } = await load();
  const failures = [{ key: KEYS[1], error: "bad not found" }];
  expect(runs).toMatchObject([
    { reason: "schedule", images: 2, changed: 1, failures },
    // Nothing is new at the first check.
    { reason: "manual", images: 2, changed: 0, failures },
  ]);
  expect(checked.map(({ key, error, failures }) => [key, error, failures]).sort()).toEqual([
    [KEYS[1], "bad not found", 2],
    [KEYS[0], null, 0],
  ]);
  expect(unchecked.map(({ serviceName, status }) => [serviceName, status])).toEqual([
    ["own", "local"],
    ["quiet", "ignored"],
  ]);
  expect(check.running).toBe(false);
});

test("runs without anything to look up are left out, old ones are removed", async () => {
  await checkImages([KEYS[2]!], "manual");
  expect((await load()).runs).toEqual([]);
  await checkImages([KEYS[0]!], "manual");
  db.update(checkRuns).set({ finishedAt: new Date(0) }).run();
  pruneHistory();
  expect((await load()).runs).toEqual([]);
});
