/** A service as Docker knows it. Coolify uses random ids there and keeps the name of its resource in a label. */
export type NamedService = { project: string; service: string; resourceName?: string | null };

export type DisplayNames = { projectName: string; serviceName: string };

/** Coolify ends the service name of an app with the time of its deployment, so it differs after each one. */
const DEPLOYMENT = /-(?:\d{8}T\d{6}|\d{12})$/i;
const PREVIEW = /-pr-\d+$/;

/** The service name without the deployment it belongs to, or null when it does not name one. */
export function withoutDeployment(service: string): string | null {
  return DEPLOYMENT.test(service) ? service.replace(DEPLOYMENT, "") : null;
}

/** Names to show for a service. The ones Docker knows are still needed for everything sent to an agent. */
export function displayNames({ project, service, resourceName }: NamedService): DisplayNames {
  if (!resourceName || !project) return { projectName: project, serviceName: service };
  const id = project.replace(PREVIEW, "");
  // Names chosen by Coolify itself end with the id.
  const name = resourceName.endsWith(`-${id}`) ? resourceName.slice(0, -id.length - 1) : resourceName;
  const projectName = name + (PREVIEW.exec(project)?.[0] ?? "");
  if (withoutDeployment(service) !== null || service === id) return { projectName, serviceName: name };
  if (service.startsWith(`${id}-pr-`)) return { projectName, serviceName: name + service.slice(id.length) };
  return { projectName, serviceName: service };
}

/** How a service is named in messages. */
export function serviceLabel({ projectName, serviceName }: DisplayNames): string {
  return projectName && projectName !== serviceName ? `${projectName}/${serviceName}` : serviceName;
}
