import { dropGrouped, list, queueGrouped, unique } from "../event-groups";
import type { EmitInput } from "../events";
import type { EventType } from "../../shared/events";
import { compareNames } from "../../shared/sort";

export type AgentEventType =
  | "agent_connected"
  | "agent_disconnected"
  | "agent_update_available"
  | "agent_updated"
  | "agent_update_failed";

/** One agent's event, as it would be emitted on its own. */
export type AgentEvent = {
  agentId: string;
  serverId: string;
  server: string;
  title: string;
  message: string;
  version: string | null;
  error?: string | null;
  /** Another event that reports the same. Channels with both only send that one. */
  coveredBy?: EventType;
  data: NonNullable<EmitInput["data"]>;
};

/** The event for a group: unchanged for one agent, a summary with every server for several. */
export function groupedEvent(type: AgentEventType, events: AgentEvent[]): EmitInput {
  if (events.length === 1) {
    const [event] = events;
    const { serverId, title, message, coveredBy, data } = event;
    return { type, serverId, title, message, data: coveredBy ? { ...data, coveredBy } : data };
  }
  const sorted = [...events].sort((a, b) => compareNames(a.server, b.server));
  const names = sorted.map((event) => event.server);
  const versions = unique(sorted.map((event) => event.version));
  const errors = unique(sorted.map((event) => event.error));
  const count = sorted.length;
  const version = versions.map((v) => `v${v}`).join(", ");

  let title: string;
  let message: string;
  if (type === "agent_connected") {
    title = `${count} agents connected`;
    message = `Agents on ${list(names)} connected`;
  } else if (type === "agent_disconnected") {
    title = `${count} agents disconnected`;
    message = `Agents on ${list(names)} lost their connection`;
  } else if (type === "agent_update_available") {
    title = `Agent update available for ${count} agents`;
    message = `Agent ${version} is available for ${list(names)}`;
  } else if (type === "agent_updated") {
    title = `${count} agents updated`;
    message = `Agents on ${list(names)} updated to ${version}`;
  } else {
    title = `Agent update failed on ${count} agents`;
    const each = sorted.map((event) => `${event.server} (${event.error ?? "unknown error"})`);
    message =
      errors.length === 1
        ? `Agents on ${list(names)} could not update: ${errors[0]}`
        : `Agents could not update: ${each.join(", ")}`;
  }
  return {
    type,
    serverId: null,
    title,
    message,
    data: {
      server: names.join(", "),
      servers: names,
      serverIds: sorted.map((event) => event.serverId),
      count,
      version: versions.join(", "),
      ...(errors.length ? { error: errors.join("; ") } : {}),
      ...(events[0]!.coveredBy ? { coveredBy: events[0]!.coveredBy } : {}),
    },
  };
}

/**
 * Queues an event of an agent. Updates and network problems usually reach every agent at once, so events of the same
 * type are sent as one.
 */
export function queueAgentEvent(type: AgentEventType, event: AgentEvent, now = Date.now()) {
  const id = event.coveredBy ? `${type} ${event.coveredBy}` : type;
  queueGrouped(id, event.agentId, event, (events: AgentEvent[]) => groupedEvent(type, events), now);
}

/** Takes back an event that was not sent yet. Returns whether there was one. */
export const dropAgentEvent = (type: AgentEventType, agentId: string) => dropGrouped(type, agentId);
