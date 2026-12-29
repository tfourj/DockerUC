import type { BackupFile } from "../../shared/backups";

export const HIDDEN = "(hidden)";

/** Settings of a service that hold no secrets. The values of all others are hidden. */
const SAFE_KEYS = new Set([
  "cap_add",
  "cap_drop",
  "container_name",
  "cpus",
  "depends_on",
  "expose",
  "hostname",
  "image",
  "init",
  "mem_limit",
  "network_mode",
  "networks",
  "platform",
  "ports",
  "privileged",
  "profiles",
  "pull_policy",
  "read_only",
  "restart",
  "stop_grace_period",
  "user",
  "volumes",
  "working_dir",
]);

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const mapValues = (object: Record<string, unknown>, map: (value: unknown, key: string) => unknown) =>
  Object.fromEntries(Object.entries(object).map(([key, value]) => [key, map(value, key)]));

/** Keeps names and hides every value. */
function hide(value: unknown): unknown {
  if (value === null || typeof value === "boolean") return value;
  if (Array.isArray(value)) return value.map(hide);
  return isObject(value) ? mapValues(value, hide) : HIDDEN;
}

/** Variables are a map, or a list of NAME=value. */
function hideEnvironment(value: unknown): unknown {
  if (!Array.isArray(value)) return hide(value);
  return value.map((line) => {
    const name = /^([A-Za-z_][A-Za-z0-9_]*)(=|$)/.exec(String(line));
    return name ? name[1] + (name[2] && `=${HIDDEN}`) : HIDDEN;
  });
}

function redactService(service: unknown): unknown {
  if (!isObject(service)) return hide(service);
  return mapValues(service, (value, key) => {
    if (key === "environment") return hideEnvironment(value);
    return SAFE_KEYS.has(key) ? value : hide(value);
  });
}

/** A compose file without values that can be secret. Comments are lost. Null when it cannot be read. */
export function redactCompose(content: string): string | null {
  try {
    const file = Bun.YAML.parse(content);
    if (!isObject(file)) return null;
    const safe = mapValues(file, (value, key) => {
      if (key === "services" && isObject(value)) return mapValues(value, redactService);
      return key === "name" || key === "version" ? value : hide(value);
    });
    return Bun.YAML.stringify(safe, null, 2);
  } catch {
    // The error can quote the file.
    return null;
  }
}

/** What the web app may show of a file. Anything but a compose file, like .env, is never shown. */
export function redactFile({ path, content }: { path: string; content: string }): BackupFile {
  return { path, content: /\.ya?ml$/i.test(path) ? redactCompose(content) : null };
}
