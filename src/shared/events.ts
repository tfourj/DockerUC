/** Event types shared by the server and the web UI. */
export const EVENT_TYPES = [
  "update_available",
  "version_available",
  "image_updated",
  "container_update_failed",
  "backup_failed",
  "script_message",
  "script_failed",
  "image_check_failed",
  "docker_unreachable",
  "docker_recovered",
  "agent_connected",
  "agent_disconnected",
  "agent_enrolled",
  "agent_update_available",
  "agent_updated",
  "agent_update_failed",
  "login",
  "test",
] as const;

export type EventType = (typeof EVENT_TYPES)[number];

export const EVENT_LABELS: Record<EventType, string> = {
  update_available: "Update available",
  version_available: "Version suggestion",
  image_updated: "Image updated",
  container_update_failed: "Container update failed",
  backup_failed: "Backup or restore failed",
  script_message: "Message of a script",
  script_failed: "Script failed",
  image_check_failed: "Image check failed",
  docker_unreachable: "Docker unreachable",
  docker_recovered: "Docker reachable again",
  agent_connected: "Agent connected",
  agent_disconnected: "Agent disconnected",
  agent_enrolled: "Agent paired",
  agent_update_available: "Agent update available",
  agent_updated: "Agent updated",
  agent_update_failed: "Agent update failed",
  login: "New sign-in",
  test: "Test notification",
};

export type Severity = "info" | "success" | "warning" | "error";

export const DEFAULT_EVENT_SEVERITY: Record<EventType, Severity> = {
  update_available: "info",
  version_available: "info",
  image_updated: "success",
  container_update_failed: "error",
  backup_failed: "error",
  script_message: "info",
  script_failed: "error",
  image_check_failed: "warning",
  docker_unreachable: "error",
  docker_recovered: "success",
  agent_connected: "info",
  agent_disconnected: "warning",
  agent_enrolled: "success",
  agent_update_available: "info",
  agent_updated: "success",
  agent_update_failed: "error",
  login: "info",
  test: "info",
};

/** Events a new channel subscribes to by default. Noisy connection events and sign-ins are opt-in. */
export const DEFAULT_CHANNEL_EVENTS: EventType[] = [
  "update_available",
  "version_available",
  "container_update_failed",
  "backup_failed",
  "script_message",
  "script_failed",
  "image_check_failed",
  "docker_unreachable",
  "docker_recovered",
  "agent_disconnected",
  "agent_update_failed",
];

export const TEMPLATE_VARIABLES = [
  "event",
  "title",
  "message",
  "server",
  "project",
  "service",
  "image",
  "current",
  "latest",
  "updates",
  "count",
  "version",
  "error",
  "time",
] as const;

export type TemplateVariable = (typeof TEMPLATE_VARIABLES)[number];

export const DEFAULT_TEMPLATE = { title: "{title}", body: "{message}" };
