import type { ImageItem } from "./types";

/** What can be backed up: a Compose project, or a container without Compose. */
export type Scope = { serverId: string; serverName: string; project: string; service: string; name: string };

export const NO_SCOPES = "Allow backups on a server first, see Install agent in its menu";

export const idOf = ({ serverId, project, service }: Pick<Scope, "serverId" | "project" | "service">) =>
  JSON.stringify([serverId, project, service]);

/** Compose projects, and containers without Compose, on servers that allow backups or, for scripts, any change. */
export function scopesOf(images: ImageItem[], forScripts = false): Scope[] {
  const scopes = new Map<string, Scope>();
  for (const { serverId, serverName, project, service, projectName, serviceName, ...image } of images) {
    const name = projectName || serviceName;
    const scope = { serverId, serverName, project, service: project ? "" : service, name };
    if (image.canBackup || (forScripts && image.canUpdate)) scopes.set(idOf(scope), scope);
  }
  return [...scopes.values()];
}
