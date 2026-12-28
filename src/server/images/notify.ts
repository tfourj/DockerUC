import { eq, inArray } from "drizzle-orm";
import { db } from "../db/client";
import { containers, images, servers } from "../db/schema";
import { emitEvent } from "../events";
import { getSettings } from "../settings";
import { describeUpdate, type Evaluation } from "../../shared/images";
import { compareNames } from "../../shared/sort";
import { evaluateRow, type ContainerRow } from "./view";

type Update = { container: ContainerRow; serverName: string; result: Evaluation };

const label = (c: ContainerRow) => (c.project ? `${c.project}/${c.service}` : c.service);
const unique = (values: string[]) => [...new Set(values.filter(Boolean))].join(", ");

function line({ container, result }: Update): string {
  return `${label(container)}: ${describeUpdate(result)}`;
}

function emitUpdates(updates: Update[]) {
  const [first] = updates;
  const { serverId } = first!.container;
  const { serverName, result } = first!;
  const lines = updates.map(line).join("\n");
  const single = updates.length === 1;
  emitEvent({
    type: "update_available",
    serverId,
    title: single
      ? `Update for ${first!.container.service} on ${serverName}`
      : `${updates.length} updates on ${serverName}`,
    message: lines,
    data: {
      server: serverName,
      project: unique(updates.map((u) => u.container.project)),
      service: unique(updates.map((u) => u.container.service)),
      image: unique(updates.map((u) => u.container.image)),
      current: single ? result.current : null,
      latest: single ? result.latest : null,
      updates: lines,
      count: updates.length,
    },
  });
}

/** Sends updates of these images that were not sent before, one notification per server or per image. */
export function notifyUpdates(keys: string[]) {
  if (!keys.length) return;
  const updates = db
    .select({ container: containers, serverName: servers.name, image: images })
    .from(containers)
    .innerJoin(servers, eq(servers.id, containers.serverId))
    .innerJoin(images, eq(images.key, containers.imageKey))
    .where(inArray(containers.imageKey, keys))
    .all()
    .map(({ container, serverName, image }) => ({ container, serverName, result: evaluateRow(container, image) }))
    .filter(({ container, result }) => result.status === "update" && result.target !== container.notifiedTarget)
    .sort((a, b) => compareNames(a.serverName, b.serverName) || compareNames(label(a.container), label(b.container)));

  for (const { container, result } of updates) {
    db.update(containers).set({ notifiedTarget: result.target }).where(eq(containers.id, container.id)).run();
  }
  const { groupUpdates } = getSettings();
  const groups = new Map<string, Update[]>();
  for (const update of updates) {
    const { container } = update;
    const id = groupUpdates ? container.serverId : `${container.serverId} ${container.imageKey}`;
    groups.set(id, [...(groups.get(id) ?? []), update]);
  }
  for (const group of groups.values()) emitUpdates(group);
}
