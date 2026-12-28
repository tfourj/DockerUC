import { eq } from "drizzle-orm";
import { db } from "../db/client";
import { containers } from "../db/schema";
import { emitEvent } from "../events";
import { getSettings } from "../settings";
import { describeUpdate, serviceLabel, type Evaluation } from "../../shared/images";
import { compareNames } from "../../shared/sort";
import { evaluateRow, serviceRows, updatePlan, type ContainerRow } from "./view";

type Update = { container: ContainerRow; serverName: string; result: Evaluation };

const unique = (values: string[]) => [...new Set(values.filter(Boolean))].join(", ");

function line({ container, result }: Update): string {
  return `${serviceLabel(container)}: ${describeUpdate(result)}`;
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
  const updates = serviceRows()
    .filter((row) => row.container.imageKey !== null && keys.includes(row.container.imageKey))
    .map((row) => {
      const result = evaluateRow(row.container, row.image);
      const { auto, build } = updatePlan(row);
      const installs = auto && build?.digest === result.target;
      return { container: row.container, serverName: row.server.name, result, installs };
    })
    // An automatic update is reported when it is done or failed.
    .filter(({ result, installs }) => result.status === "update" && !installs)
    .filter(({ container, result }) => result.target !== container.notifiedTarget)
    .sort(
      ({ container: a, serverName: x }, { container: b, serverName: y }) =>
        compareNames(x, y) || compareNames(serviceLabel(a), serviceLabel(b)),
    );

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
