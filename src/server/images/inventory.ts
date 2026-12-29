import { and, eq, inArray } from "drizzle-orm";
import { db } from "../db/client";
import { containers, images, servers, serviceUpdates } from "../db/schema";
import { list, queueGrouped, unique } from "../event-groups";
import { emitEvent, type EmitInput } from "../events";
import { buildName, imageKey, imageVersion, parseImageRef, shortDigest } from "../../shared/images";
import { isExcluded } from "../../shared/exclude";
import { serviceLabel, withoutDeployment } from "../../shared/names";
import { compareNames } from "../../shared/sort";
import type { Inventory, InventoryItem } from "../../shared/images";
import { queueImageChecks } from "./checker";
import { namesOf } from "./names";
import { showsDigest } from "./service-settings";
import { knownVersion } from "./view";

const SOURCE_LABEL = "org.opencontainers.image.source";

function sourceUrl(labels: Record<string, string>): string | null {
  const value = labels[SOURCE_LABEL]?.trim() ?? "";
  return /^https?:\/\//i.test(value) ? value : null;
}

function toRow(serverId: string, item: InventoryItem) {
  const ref = parseImageRef(item.image);
  const created = new Date(item.createdAt);
  return {
    serverId,
    project: item.project,
    service: item.service,
    resourceName: item.resourceName || null,
    container: item.container,
    replicas: item.replicas,
    state: item.state,
    image: item.image,
    imageKey: ref && item.digests.length ? imageKey(ref) : null,
    tag: ref?.tag ?? null,
    imageId: item.imageId,
    digests: item.digests,
    version: ref ? imageVersion(ref.repository, ref.tag, item) : null,
    sourceUrl: sourceUrl(item.labels),
    // Reproducible builds use dates like 1970 or 0001.
    imageCreatedAt: created.getUTCFullYear() > 2000 ? created : null,
    updatedAt: new Date(),
  };
}

type Row = ReturnType<typeof toRow>;
type Existing = typeof containers.$inferSelect;

type Updated = { serverId: string; serverName: string; before: Existing; after: Row; showDigest: boolean };

function versions({ before, after, showDigest }: Updated) {
  const name = ({ version, tag, digests, imageId }: Existing | Row) =>
    buildName({ version, tag, digest: digests[0] }, showDigest) ?? shortDigest(imageId);
  return { current: name(before), latest: name(after) };
}

/** The event for services that got the same update, usually on several servers. */
function updatedEvent(updates: Updated[]): EmitInput {
  const { after } = updates[0]!;
  const { current, latest } = versions(updates[0]!);
  const servers = unique(updates.map((u) => u.serverName)).sort(compareNames);
  const serverIds = unique(updates.map((u) => u.serverId));
  const names = updates.map((u) => namesOf(u.after));
  const services = unique(names.map((name) => name.serviceName));
  const labels = unique(names.map(serviceLabel));
  const single = serverIds.length === 1;
  const change = current === latest ? `got a new build of ${current}` : `went from ${current} to ${latest}`;
  return {
    type: "image_updated",
    serverId: single ? after.serverId : null,
    title: `${list(services)} updated on ${single ? servers[0] : `${serverIds.length} servers`}`,
    message: `${list(single ? labels : services)} on ${list(servers)} ${change}`,
    data: {
      server: servers.join(", "),
      ...(single ? {} : { servers, serverIds }),
      project: unique(names.map((name) => name.projectName)).join(", "),
      service: services.join(", "),
      image: after.image,
      current,
      latest,
      count: updates.length,
    },
  };
}

/** Records that a service now runs another build of the same image, usually after a pull. */
function queueUpdated(update: Updated) {
  const { serverId, after } = update;
  const { current, latest } = versions(update);
  const key = `${serverId}\n${after.project}\n${after.service}`;
  queueGrouped(`image_updated ${after.image} ${current} ${latest}`, key, update, updatedEvent);
}

/** Same repository: a service switched to a different image was changed, not updated. */
function sameRepository(a: string, b: string): boolean {
  const [x, y] = [parseImageRef(a), parseImageRef(b)];
  return !!x && !!y && x.registry === y.registry && x.repository === y.repository;
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Coolify renames an app with each deployment. Its settings and what was notified go on under the new name. */
function takeOver(tx: Tx, { serverId, project, service }: Row, reported: Set<string>) {
  const name = withoutDeployment(service);
  if (name === null) return;
  const ofProject = and(eq(serviceUpdates.serverId, serverId), eq(serviceUpdates.project, project));
  const rows = tx.select().from(serviceUpdates).where(ofProject).all();
  if (rows.some((row) => row.service === service)) return;
  const earlier = rows.filter((row) => withoutDeployment(row.service) === name);
  const last = earlier.sort((a, b) => compareNames(a.service, b.service)).at(-1);
  if (!last) return;
  const lastRun = { status: null, target: null, error: null, notifiedTarget: null, changedAt: null };
  tx.insert(serviceUpdates).values({ ...last, ...lastRun, service }).run();
  // During a deployment the old one still runs next to the new one.
  const gone = earlier.map((row) => row.service).filter((old) => !reported.has(`${project}\n${old}`));
  if (gone.length) tx.delete(serviceUpdates).where(and(ofProject, inArray(serviceUpdates.service, gone))).run();
}

/** Stores an agent's report: adds, updates and removes services, and has new images checked. */
export function saveInventory(serverId: string, inventory: Inventory, now = new Date()) {
  const server = db.select().from(servers).where(eq(servers.id, serverId)).get();
  if (!server) return;

  if (inventory.error) {
    db.update(servers).set({ dockerError: inventory.error }).where(eq(servers.id, serverId)).run();
    if (!server.dockerError) {
      emitEvent({
        type: "docker_unreachable",
        serverId,
        title: `Docker unreachable on ${server.name}`,
        message: `The agent on ${server.name} cannot read Docker: ${inventory.error}`,
        data: { server: server.name, error: inventory.error },
      });
    }
    return;
  }

  const existing = db.select().from(containers).where(eq(containers.serverId, serverId)).all();
  const known = new Map(existing.map((row) => [`${row.project}\n${row.service}`, row]));
  const updated: { before: Existing; after: Row }[] = [];
  const imagesInUse = new Map<string, Row>();
  /** Digests of services that are new or run another image than before. */
  const changed = new Map<string, string[]>();

  const reported = new Set(inventory.items.map((item) => `${item.project}\n${item.service}`));

  db.transaction((tx) => {
    for (const item of inventory.items) {
      if (isExcluded(item, server)) continue;
      const row = toRow(serverId, item);
      const id = `${row.project}\n${row.service}`;
      const before = known.get(id);
      const image = row.imageKey && tx.select().from(images).where(eq(images.key, row.imageKey)).get();
      if (image) row.version ??= knownVersion(image, row.digests);
      known.delete(id);
      if (row.imageKey) {
        imagesInUse.set(row.imageKey, row);
        if (before?.imageId !== row.imageId) changed.set(row.imageKey, row.digests);
      }
      if (!before) {
        tx.insert(containers).values(row).onConflictDoNothing().run();
        takeOver(tx, row, reported);
        continue;
      }
      // A version found from the registry's tags is kept as long as the image stays the same.
      if (before.imageId === row.imageId) row.version ??= before.version;
      tx.update(containers).set(row).where(eq(containers.id, before.id)).run();
      const replaced = before.imageId !== row.imageId;
      if (replaced && sameRepository(before.image, row.image)) updated.push({ before, after: row });
    }
    const gone = [...known.values()].map((row) => row.id);
    if (gone.length) tx.delete(containers).where(inArray(containers.id, gone)).run();
    for (const key of imagesInUse.keys()) {
      const ref = parseImageRef(imagesInUse.get(key)!.image)!;
      const { registry, repository } = ref;
      tx.insert(images).values({ key, registry, repository, tag: ref.tag! }).onConflictDoNothing().run();
      // A server that just pulled may be ahead of the last check, so the known digest is looked up again.
      const image = tx.select().from(images).where(eq(images.key, key)).get()!;
      const digests = changed.get(key);
      const seen = [image.digest, ...image.builds.map((build) => build.digest)];
      const pulled = digests && image.digest && !digests.some((digest) => seen.includes(digest));
      if (pulled) tx.update(images).set({ checkedAt: null }).where(eq(images.key, key)).run();
    }
    tx.update(servers)
      .set({ dockerVersion: inventory.dockerVersion, dockerError: null, reportedAt: now })
      .where(eq(servers.id, serverId))
      .run();
  });

  if (server.dockerError) {
    emitEvent({
      type: "docker_recovered",
      serverId,
      title: `Docker reachable on ${server.name}`,
      message: `The agent on ${server.name} can read Docker again`,
      data: { server: server.name },
    });
  }
  for (const change of updated) {
    queueUpdated({ serverId, serverName: server.name, ...change, showDigest: showsDigest(change.after) });
  }
  queueImageChecks([...imagesInUse.keys()], { onlyNew: true });
}

/** Removes services that are excluded by now. Those no longer excluded return with the agent's next report. */
export function dropExcluded(server: typeof servers.$inferSelect) {
  const rows = db.select().from(containers).where(eq(containers.serverId, server.id)).all();
  const gone = rows.filter((row) => isExcluded(row, server)).map((row) => row.id);
  if (gone.length) db.delete(containers).where(inArray(containers.id, gone)).run();
}
