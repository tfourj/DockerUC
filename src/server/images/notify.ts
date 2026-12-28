import { emitEvent } from "../events";
import { list, unique } from "../event-groups";
import { getSettings } from "../settings";
import { describeUpdate, isSuggestion, type Offer } from "../../shared/images";
import { serviceLabel } from "../../shared/names";
import { compareNames } from "../../shared/sort";
import { saveServiceUpdate } from "./updates";
import { evaluateRow, isUpdating, serviceRows, updatePlan, type ServiceRow } from "./view";

/** New updates wait until none was found for this long, so that those found or installed meanwhile are no message. */
export const UPDATES_QUIET_MS = 5 * 60_000;
/** They are sent at the latest after this long. */
export const UPDATES_MAX_MS = 15 * 60_000;
/** Sent updates remembered per service. */
const MAX_NOTIFIED = 50;

type Update = { row: ServiceRow; offer: Offer };

const change = ({ row, offer }: Update) => `${row.container.imageKey} ${describeUpdate(offer)}`;
const join = (values: string[]) => unique(values).join(", ");

/** One line per service on one server. On several servers, one line per image that names them. */
function describe(updates: Update[], serverCount: number): string {
  if (serverCount === 1) {
    return updates.map(({ row, offer }) => `${serviceLabel(row.container)}: ${describeUpdate(offer)}`).join("\n");
  }
  const lines = [...Map.groupBy(updates, change).values()].map((same) => {
    const services = unique(same.map(({ row }) => row.container.serviceName));
    const servers = unique(same.map(({ row }) => row.server.name));
    return `${services.join(", ")}: ${describeUpdate(same[0]!.offer)} (${servers.join(", ")})`;
  });
  return lines.join("\n");
}

/** Sends updates, or suggested versions, as one message. */
function emitUpdates(updates: Update[]) {
  const { row, offer } = updates[0]!;
  const servers = unique(updates.map((u) => u.row.server.name));
  const serverIds = unique(updates.map((u) => u.row.server.id));
  const services = unique(updates.map((u) => u.row.container.serviceName));
  const where = serverIds.length === 1 ? servers[0]! : `${serverIds.length} servers`;
  const message = describe(updates, serverIds.length);
  const suggested = isSuggestion(offer);
  const single = updates.every((update) => change(update) === change(updates[0]!));
  emitEvent({
    type: suggested ? "version_available" : "update_available",
    serverId: serverIds.length === 1 ? row.server.id : null,
    title:
      single && (updates.length === 1 || serverIds.length > 1)
        ? `${suggested ? "Newer version of" : "Update for"} ${list(services)} on ${where}`
        : `${updates.length} ${suggested ? "newer versions" : "updates"} on ${where}`,
    message,
    data: {
      server: servers.join(", "),
      ...(serverIds.length > 1 ? { servers, serverIds } : {}),
      project: join(updates.map((u) => u.row.container.projectName)),
      service: services.join(", "),
      image: join(updates.map((u) => u.row.container.image)),
      current: single ? offer.current : null,
      latest: single ? offer.latest : null,
      updates: message,
      count: updates.length,
    },
  });
}

function unsentUpdates(): Update[] {
  const updates = serviceRows().flatMap((row) => {
    const { container, image, update } = row;
    // One that is being installed is reported when it is done or failed, like an automatic update.
    if (isUpdating(update)) return [];
    const { auto, build } = updatePlan(row);
    return evaluateRow(container, image)
      .offers.filter(({ status, target }) => status === "update" && !(auto && build?.digest === target))
      .filter(({ target }) => !update?.notified.includes(target))
      .map((offer) => ({ row, offer }));
  });
  return updates.sort(
    ({ row: a }, { row: b }) =>
      compareNames(a.server.name, b.server.name) ||
      compareNames(serviceLabel(a.container), serviceLabel(b.container)),
  );
}

/** Sends what was not sent before, together or per image. Suggested versions are a message of their own. */
export function notifyUpdates(updates = unsentUpdates()) {
  for (const [{ container, update }, found] of Map.groupBy(updates, ({ row }) => row)) {
    const notified = [...(update?.notified ?? []), ...found.map(({ offer }) => offer.target)].slice(-MAX_NOTIFIED);
    saveServiceUpdate(container, { notified });
  }
  if (!updates.length) return;
  const { groupUpdates } = getSettings();
  const groups = Map.groupBy(updates, ({ row, offer }) => {
    return `${isSuggestion(offer)} ${groupUpdates ? "" : row.container.imageKey}`;
  });
  for (const group of groups.values()) emitUpdates(group);
}

let waiting: { known: Set<string>; startedAt: number; changedAt: number } | null = null;

/** Runs regularly and sends updates once they waited long enough. */
export function notifyDueUpdates(now = Date.now()) {
  const updates = unsentUpdates();
  if (!updates.length) {
    waiting = null;
    return;
  }
  const ids = updates.map(({ row, offer }) => `${row.container.id} ${offer.target}`);
  waiting ??= { known: new Set(), startedAt: now, changedAt: now };
  if (ids.some((id) => !waiting!.known.has(id))) waiting.changedAt = now;
  for (const id of ids) waiting.known.add(id);
  if (now - waiting.changedAt < UPDATES_QUIET_MS && now - waiting.startedAt < UPDATES_MAX_MS) return;
  waiting = null;
  notifyUpdates(updates);
}
