import { DEFAULT_TEMPLATE, EVENT_TYPES, type EventType } from "./events";
import type { Template } from "./templates";

export type TemplatePreset = { id: string; label: string; templates: Record<EventType, Template> };

type Detail = "server" | "project" | "service" | "image" | "updates" | "version" | "error" | "time";

/** One line per value. Lines whose value is empty for an event are left out when rendering. */
const DETAILS: Record<Detail, { icon: string; text: string }> = {
  server: { icon: "🖥️", text: "{server}" },
  project: { icon: "🗂️", text: "Project {project}" },
  service: { icon: "🧩", text: "Service {service}" },
  image: { icon: "📦", text: "{image}" },
  updates: { icon: "⬆️", text: "{updates}" },
  version: { icon: "🏷️", text: "Version {version}" },
  error: { icon: "❗", text: "{error}" },
  time: { icon: "🕒", text: "{time}" },
};

type EventSpec = {
  icon: string;
  /** The message in the template's own words. */
  summary: string;
  /** Values that matter most for the event. */
  key: Detail[];
  /** Further values shown by the detailed presets. */
  more: Detail[];
};

const EVENTS: Record<EventType, EventSpec> = {
  update_available: { icon: "🆕", summary: "Updates on {server}", key: ["updates"], more: ["image", "time"] },
  version_available: {
    icon: "💡",
    summary: "Suggestions on {server}",
    key: ["updates"],
    more: ["image", "time"],
  },
  image_updated: {
    icon: "✅",
    summary: "{service} went from {current} to {latest}",
    key: ["server"],
    more: ["project", "image", "time"],
  },
  container_update_failed: {
    icon: "⚠️",
    summary: "{service} on {server} could not be updated",
    key: ["error"],
    more: ["project", "image", "time"],
  },
  backup_failed: { icon: "⚠️", summary: "{title}", key: ["error"], more: ["project", "time"] },
  script_message: { icon: "📜", summary: "{message}", key: [], more: ["project", "service", "time"] },
  script_failed: { icon: "⚠️", summary: "{title}", key: ["error"], more: ["project", "time"] },
  image_check_failed: { icon: "⚠️", summary: "{image} could not be checked", key: ["error"], more: ["time"] },
  docker_unreachable: { icon: "🛑", summary: "Docker is unreachable on {server}", key: ["error"], more: ["time"] },
  docker_recovered: { icon: "✅", summary: "Docker is reachable on {server} again", key: [], more: ["time"] },
  agent_connected: { icon: "🔗", summary: "Agent on {server} connected", key: ["version"], more: ["time"] },
  agent_disconnected: { icon: "🔌", summary: "Agent on {server} disconnected", key: [], more: ["time"] },
  agent_enrolled: { icon: "🤝", summary: "Agent paired with {server}", key: ["version"], more: ["time"] },
  agent_update_available: { icon: "🆕", summary: "Agent update for {server}", key: ["version"], more: ["time"] },
  agent_updated: { icon: "⬆️", summary: "Agent on {server} updated", key: ["version"], more: ["time"] },
  agent_update_failed: {
    icon: "⚠️",
    summary: "Agent on {server} could not update",
    key: ["error"],
    more: ["version", "time"],
  },
  login: { icon: "🔐", summary: "{message}", key: [], more: ["time"] },
  test: { icon: "🧪", summary: "{message}", key: [], more: ["time"] },
};

/** A short title and one line for the simplified presets. Changes read as `from → to`. */
const SIMPLE: Record<EventType, { title: string; line: string }> = {
  update_available: { title: "Updates {server}", line: "{updates}" },
  version_available: { title: "Suggestions {server}", line: "{updates}" },
  image_updated: { title: "Updated {service}", line: "{server}: {current} → {latest}" },
  container_update_failed: { title: "Update failed", line: "{server} {service}: {error}" },
  backup_failed: { title: "Backup problem", line: "{server} {project}: {error}" },
  script_message: { title: "{title}", line: "{message}" },
  script_failed: { title: "Script problem", line: "{server} {project}: {error}" },
  image_check_failed: { title: "Check failed", line: "{image}: {error}" },
  docker_unreachable: { title: "Docker down {server}", line: "{error}" },
  docker_recovered: { title: "Docker up", line: "{server}" },
  agent_connected: { title: "Agent connected", line: "{server}: v{version}" },
  agent_disconnected: { title: "Agent disconnected", line: "{server}" },
  agent_enrolled: { title: "Agent paired", line: "{server}: v{version}" },
  agent_update_available: { title: "Agent update available", line: "{server} → v{version}" },
  agent_updated: { title: "Agent updated", line: "{server} → v{version}" },
  agent_update_failed: { title: "Agent update failed", line: "{server}: {error}" },
  login: { title: "New sign-in", line: "{message}" },
  test: { title: "Test notification", line: "{message}" },
};

type LineStyle = "text" | "icon" | "icon-text";

function detailLine(detail: Detail, style: LineStyle): string {
  const { icon, text } = DETAILS[detail];
  if (style === "text") return text;
  return style === "icon" ? `${icon} {${detail}}` : `${icon} ${text}`;
}

function body(lead: string, details: Detail[], style: LineStyle, gap = "\n"): string {
  const lines = details.map((detail) => detailLine(detail, style)).join("\n");
  if (!lead) return lines || "{message}";
  return lines ? `${lead}${gap}${lines}` : lead;
}

function forEachEvent(build: (spec: EventSpec) => Template): Record<EventType, Template> {
  return Object.fromEntries(EVENT_TYPES.map((type) => [type, build(EVENTS[type])])) as Record<EventType, Template>;
}

const iconTitle = (spec: EventSpec) => `${spec.icon} {title}`;

function simplified(withIcons: boolean): Record<EventType, Template> {
  return Object.fromEntries(
    EVENT_TYPES.map((type) => {
      const { title, line } = SIMPLE[type];
      if (!withIcons) return [type, { title, body: line }];
      return [type, { title: `${EVENTS[type].icon} ${title}`, body: line.replaceAll(" → ", " ➡️ ") }];
    }),
  ) as Record<EventType, Template>;
}

/** Ready-made template sets. The first one is the built-in default. */
export const TEMPLATE_PRESETS: TemplatePreset[] = [
  { id: "default", label: "Default", templates: forEachEvent(() => DEFAULT_TEMPLATE) },
  {
    id: "minimal",
    label: "Minimalistic",
    templates: forEachEvent((spec) => ({ title: "{title}", body: body("", spec.key, "text") })),
  },
  {
    id: "detailed",
    label: "Detailed",
    templates: forEachEvent((spec) => ({
      title: "{title}",
      // The message already states the error and the updates.
      body: body(
        "{message}",
        [...spec.key, ...spec.more].filter((d) => d !== "error" && d !== "updates"),
        "text",
        "\n\n",
      ),
    })),
  },
  { id: "simple", label: "Simplified", templates: simplified(false) },
  {
    id: "icon-default",
    label: "Icon Default",
    templates: forEachEvent((spec) => ({ title: iconTitle(spec), body: body(spec.summary, spec.key, "icon-text") })),
  },
  {
    id: "icon-minimal",
    label: "Icon Minimalistic",
    templates: forEachEvent((spec) => ({ title: iconTitle(spec), body: body("", spec.key, "icon") })),
  },
  {
    id: "icon-detailed",
    label: "Icon Detailed",
    templates: forEachEvent((spec) => ({
      title: iconTitle(spec),
      body: body(spec.summary, [...spec.key, ...spec.more], "icon-text"),
    })),
  },
  { id: "icon-simple", label: "Icon Simplified", templates: simplified(true) },
];

/** The preset whose templates equal the given ones for every event type, if any. */
export function matchTemplatePreset(templates: Record<string, Template>): TemplatePreset | undefined {
  return TEMPLATE_PRESETS.find((preset) =>
    EVENT_TYPES.every((type) => {
      const current = templates[type] ?? DEFAULT_TEMPLATE;
      return current.title === preset.templates[type].title && current.body === preset.templates[type].body;
    }),
  );
}
