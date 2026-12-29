import { DEFAULT_TEMPLATE, type EventType } from "./events";
import { formatEventTime, type TimeFormat } from "./time";

export type TemplateVars = Record<string, string>;

export type Template = { title: string; body: string };

const PLACEHOLDER = /\{([a-z_]+)\}/gi;

/** A line is dropped when it has placeholders and every one of them is empty for this event. */
function hasOnlyEmptyValues(line: string, vars: TemplateVars): boolean {
  const names = [...line.matchAll(PLACEHOLDER)].map((match) => match[1]);
  return names.length > 0 && names.every((name) => vars[name] === "");
}

/**
 * Replace {name} placeholders. Unknown placeholders are left untouched, and lines whose values are
 * all empty are left out.
 */
export function renderTemplate(template: string, vars: TemplateVars): string {
  const lines = template.split("\n");
  const kept = lines.filter((line) => !hasOnlyEmptyValues(line, vars));
  const text = kept.join("\n").replace(PLACEHOLDER, (match, name: string) => (name in vars ? vars[name] : match));
  return kept.length < lines.length ? text.trim() : text;
}

/** Render a notification. A title or body that comes out empty falls back to the event's own. */
export function renderMessage(template: Template, vars: TemplateVars): Template {
  return {
    title: renderTemplate(template.title, vars) || vars.title || "",
    body: renderTemplate(template.body, vars) || vars.message || "",
  };
}

/** Channel override first, then the global template for the event type, then the default. */
export function resolveTemplate(
  eventType: string,
  global: Record<string, Template>,
  channel: { titleTemplate?: string | null; bodyTemplate?: string | null },
): Template {
  const base = global[eventType] ?? DEFAULT_TEMPLATE;
  return {
    title: channel.titleTemplate?.trim() ? channel.titleTemplate : base.title,
    body: channel.bodyTemplate?.trim() ? channel.bodyTemplate : base.body,
  };
}

type Sample = { title: string; message: string; vars?: Partial<TemplateVars> };

const SAMPLE_VARS: TemplateVars = {
  server: "nas",
  project: "",
  service: "",
  image: "",
  current: "",
  latest: "",
  updates: "",
  count: "",
  version: "",
  error: "",
};

/** Example events used to preview templates in the UI. */
const SAMPLES: Record<EventType, Sample> = {
  update_available: {
    title: "2 updates on nas",
    message: "web/nginx: 1.27.3 → 1.29.0\nmedia/jellyfin: 10.10.3 → 10.10.6",
    vars: {
      project: "web, media",
      service: "nginx, jellyfin",
      image: "nginx:1.27.3, jellyfin/jellyfin:latest",
      updates: "web/nginx: 1.27.3 → 1.29.0\nmedia/jellyfin: 10.10.3 → 10.10.6",
      count: "2",
    },
  },
  version_available: {
    title: "2 newer versions on nas",
    message: "web/db: 18.4-alpine → 18.7-alpine\nweb/db: 18.4-alpine → 19.0-alpine",
    vars: {
      project: "web",
      service: "db",
      image: "postgres:18.4-alpine",
      updates: "web/db: 18.4-alpine → 18.7-alpine\nweb/db: 18.4-alpine → 19.0-alpine",
      count: "2",
    },
  },
  image_updated: {
    title: "nginx updated on nas",
    message: "web/nginx on nas went from 1.27.3 to 1.29.0",
    vars: { project: "web", service: "nginx", image: "nginx:1.29.0", current: "1.27.3", latest: "1.29.0" },
  },
  container_update_failed: {
    title: "Could not update nginx on nas",
    message: "web/nginx on nas was not updated: its health check failed",
    vars: { project: "web", service: "nginx", image: "nginx:latest", error: "its health check failed" },
  },
  backup_failed: {
    title: "Could not back up web on nas",
    message: "Could not back up web on nas: the storage returned HTTP 403 AccessDenied",
    vars: { project: "web", error: "the storage returned HTTP 403 AccessDenied" },
  },
  script_message: {
    title: "restart after database on nas",
    message: "db on nas was updated",
    vars: { project: "web", service: "db" },
  },
  script_failed: {
    title: "Script restart after database failed on nas",
    message: "restart after database on nas: could not restart worker: agent is not connected",
    vars: { project: "web", error: "could not restart worker: agent is not connected" },
  },
  image_check_failed: {
    title: "Could not check ghcr.io/example/app:latest",
    message: "Could not check ghcr.io/example/app:latest: access denied",
    vars: { server: "", image: "ghcr.io/example/app:latest", error: "access denied" },
  },
  docker_unreachable: {
    title: "Docker unreachable on nas",
    message: "The agent on nas cannot read Docker: permission denied",
    vars: { error: "permission denied" },
  },
  docker_recovered: { title: "Docker reachable on nas", message: "The agent on nas can read Docker again" },
  agent_connected: {
    title: "nas connected",
    message: "Agent on nas connected (v1.4.0)",
    vars: { version: "1.4.0" },
  },
  agent_disconnected: { title: "nas disconnected", message: "Agent on nas lost its connection" },
  agent_enrolled: {
    title: "nas paired",
    message: "Agent on nas paired with nas (v1.4.0)",
    vars: { version: "1.4.0" },
  },
  agent_update_available: {
    title: "Agent update available for nas",
    message: "Agent v1.5.0 is available for nas (running v1.4.0)",
    vars: { version: "1.5.0" },
  },
  agent_updated: {
    title: "3 agents updated",
    message: "Agents on nas, pi and vps updated to v1.5.0",
    vars: { server: "nas, pi, vps", count: "3", version: "1.5.0" },
  },
  agent_update_failed: {
    title: "Agent update failed on nas",
    message: "Agent on nas could not update: checksum mismatch",
    vars: { error: "checksum mismatch" },
  },
  login: {
    title: "New sign-in to DockerUC",
    message: "admin@example.com signed in with password and authenticator app from Chrome on macOS (203.0.113.7)",
    vars: { server: "" },
  },
  test: {
    title: "DockerUC test notification",
    message: 'This is a test from DockerUC for channel "Phone".',
  },
};

/** Timezone and clock used for `{time}`, as the server would format it. */
export type TimeOptions = { timeZone?: string; timeFormat?: TimeFormat };

/** Variables for an example event of the given type, as the server would build them. */
export function sampleTemplateVars(eventType: EventType, now = new Date(), time: TimeOptions = {}): TemplateVars {
  const sample = SAMPLES[eventType];
  return {
    ...SAMPLE_VARS,
    ...sample.vars,
    event: eventType,
    title: sample.title,
    message: sample.message,
    time: formatEventTime(now, time.timeZone, time.timeFormat),
  } as TemplateVars;
}

/** Render a template against an example event of the given type. */
export function previewTemplate(
  eventType: EventType,
  template: Template,
  now = new Date(),
  time: TimeOptions = {},
): Template {
  return renderMessage(template, sampleTemplateVars(eventType, now, time));
}
