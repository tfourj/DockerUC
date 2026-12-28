import { emitEvent, type EmitInput } from "./events";

/** Events that belong together and follow each other within this time become one. */
export const GROUP_QUIET_MS = 60_000;
/** A group is sent at the latest this long after its first event, even if more keep arriving. */
export const GROUP_MAX_MS = 5 * 60_000;

type Group = {
  items: Map<string, unknown>;
  build: (items: never[]) => EmitInput;
  startedAt: number;
  timer: ReturnType<typeof setTimeout>;
};

const groups = new Map<string, Group>();

/** "nas", "nas and pi", "nas, pi and vps". */
export function list(names: string[]): string {
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

export function unique(values: (string | null | undefined)[]): string[] {
  return [...new Set(values.filter((value): value is string => !!value))];
}

/** Time until a group is sent: the quiet window, cut short once the group reaches its maximum age. */
export function groupDelay(startedAt: number, now: number): number {
  return Math.max(0, Math.min(GROUP_QUIET_MS, startedAt + GROUP_MAX_MS - now));
}

/** Emits a waiting group now. */
export function flushGroup(id: string) {
  const group = groups.get(id);
  if (!group) return;
  clearTimeout(group.timer);
  groups.delete(id);
  emitEvent(group.build([...group.items.values()] as never[]));
}

/** Emits everything that waits, so that nothing is lost when DockerUC stops. */
export function flushGroups() {
  for (const id of [...groups.keys()]) flushGroup(id);
}

/** Holds an event until its group is complete. A later one with the same key replaces the earlier one. */
export function queueGrouped<T>(id: string, key: string, item: T, build: (items: T[]) => EmitInput, now = Date.now()) {
  const existing = groups.get(id);
  if (existing) clearTimeout(existing.timer);
  const items = existing?.items ?? new Map<string, unknown>();
  const startedAt = existing?.startedAt ?? now;
  items.set(key, item);
  const timer = setTimeout(() => flushGroup(id), groupDelay(startedAt, now));
  groups.set(id, { items, build, startedAt, timer });
}

/** Takes back an event that was not sent yet. Returns whether there was one. */
export function dropGrouped(id: string, key: string): boolean {
  const group = groups.get(id);
  if (!group?.items.delete(key)) return false;
  if (!group.items.size) {
    clearTimeout(group.timer);
    groups.delete(id);
  }
  return true;
}
