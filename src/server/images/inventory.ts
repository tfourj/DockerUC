import { eq, inArray } from "drizzle-orm";
import { db } from "../db/client";
import { containers, images, servers } from "../db/schema";
import { list, queueGrouped, unique } from "../event-groups";
import { emitEvent, type EmitInput } from "../events";
import { imageKey, imageVersion, parseImageRef, serviceLabel, shortDigest } from "../../shared/images";
import { isExcluded } from "../../shared/exclude";
import { compareNames } from "../../shared/sort";
import type { Inventory, InventoryItem } from "../../shared/images";
import { queueImageChecks } from "./checker";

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

type Updated = { serverId: string; serverName: string; before: Existing; after: Row };

function versions({ before, after }: Pick<Updated, "before" | "after">) {
  const current = before.version ?? before.tag ?? shortDigest(before.imageId);
  const latest = after.version ?? after.tag ?? shortDigest(after.imageId);
  return { current, latest };
}

/** The event for services that got the same update, usually on several servers. */
function updatedEvent(updates: Updated[]): EmitInput {
  const { after } = updates[0]!;
  const { current, latest } = versions(updates[0]!);
  const servers = unique(updates.map((u) => u.serverName)).sort(compareNames);
  const serverIds = unique(updates.map((u) => u.serverId));
  const services = unique(updates.map((u) => u.after.service));
  const labels = unique(updates.map((u) => serviceLabel(u.after)));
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
      project: unique(updates.map((u) => u.after.project)).join(", "),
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

  db.transaction((tx) => {
    for (const item of inventory.items) {
      if (isExcluded(item, server)) continue;
      const row = toRow(serverId, item);
      const id = `${row.project}\n${row.service}`;
      const before = known.get(id);
      known.delete(id);
      if (row.imageKey) {
        imagesInUse.set(row.imageKey, row);
        if (before?.imageId !== row.imageId) changed.set(row.imageKey, row.digests);
      }
      if (!before) {
        tx.insert(containers).values(row).onConflictDoNothing().run();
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
      const pulled = changed.has(key) && image.digest && !changed.get(key)!.includes(image.digest);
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
  for (const change of updated) queueUpdated({ serverId, serverName: server.name, ...change });
  queueImageChecks([...imagesInUse.keys()], { onlyNew: true });
}

/** Removes services that are excluded by now. Those no longer excluded return with the agent's next report. */
export function dropExcluded(server: typeof servers.$inferSelect) {
  const rows = db.select().from(containers).where(eq(containers.serverId, server.id)).all();
  const gone = rows.filter((row) => isExcluded(row, server)).map((row) => row.id);
  if (gone.length) db.delete(containers).where(inArray(containers.id, gone)).run();
}
