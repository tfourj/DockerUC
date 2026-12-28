import { eq } from "drizzle-orm";
import { db } from "../db/client";
import { containers } from "../db/schema";
import { emitEvent } from "../events";
import { getSettings } from "../settings";
import { describeUpdate, serviceLabel, type Offer } from "../../shared/images";
import { compareNames } from "../../shared/sort";
import { evaluateRow, serviceRows, updatePlan, type ContainerRow } from "./view";

type Update = { container: ContainerRow; serverName: string; offer: Offer };

const unique = (values: string[]) => [...new Set(values.filter(Boolean))].join(", ");

function line({ container, offer }: Update): string {
  return `${serviceLabel(container)}: ${describeUpdate(offer)}`;
}

function emitUpdates(updates: Update[]) {
  const [first] = updates;
  const { serverId } = first!.container;
  const { serverName, offer } = first!;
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
      current: single ? offer.current : null,
      latest: single ? offer.latest : null,
      updates: lines,
      count: updates.length,
    },
  });
}

/** Sends updates of these images that were not sent before, one notification per server or per image. */
export function notifyUpdates(keys: string[]) {
  if (!keys.length) return;
  const updates: Update[] = [];
  for (const row of serviceRows()) {
    const { container, server, image } = row;
    if (!container.imageKey || !keys.includes(container.imageKey)) continue;
    const { offers } = evaluateRow(container, image);
    const { auto, build } = updatePlan(row);
    // An automatic update is reported when it is done or failed.
    const found = offers.filter(({ status, target }) => status === "update" && !(auto && build?.digest === target));
    const unsent = found.filter(({ target }) => !container.notified.includes(target));
    if (!unsent.length) continue;
    updates.push(...unsent.map((offer) => ({ container, serverName: server.name, offer })));
    const known = container.notified.filter((target) => offers.some((offer) => offer.target === target));
    const notified = [...known, ...unsent.map(({ target }) => target)];
    db.update(containers).set({ notified }).where(eq(containers.id, container.id)).run();
  }
  updates.sort(
    ({ container: a, serverName: x }, { container: b, serverName: y }) =>
      compareNames(x, y) || compareNames(serviceLabel(a), serviceLabel(b)),
  );

  const { groupUpdates } = getSettings();
  const groups = new Map<string, Update[]>();
  for (const update of updates) {
    const { container } = update;
    const id = groupUpdates ? container.serverId : `${container.serverId} ${container.imageKey}`;
    groups.set(id, [...(groups.get(id) ?? []), update]);
  }
  for (const group of groups.values()) emitUpdates(group);
}
