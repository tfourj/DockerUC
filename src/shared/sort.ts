const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** Natural, case-insensitive name order: "pve-2" before "pve-10", "alpha" before "Zeta". */
export function compareNames(a: string, b: string): number {
  return collator.compare(a, b);
}

/** Puts services with an update first, and the projects they belong to. The order stays the same otherwise. */
export function updatesFirst<T extends { project: string; status: string }>(services: T[]): T[] {
  const waits = ({ status }: T) => Number(status !== "update");
  const projects = [...Map.groupBy(services, ({ project }) => project).values()];
  const sorted = projects.map((group) => group.toSorted((a, b) => waits(a) - waits(b)));
  return sorted.sort((a, b) => waits(a[0]!) - waits(b[0]!)).flat();
}
