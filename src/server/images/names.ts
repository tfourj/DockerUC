import { displayNames, type DisplayNames, type NamedService } from "../../shared/names";
import { getSettings } from "../settings";

/** Names to show for a service, with those from Coolify unless turned off. */
export function namesOf(service: NamedService): DisplayNames {
  const { project, resourceName } = service;
  return displayNames({ project, service: service.service, resourceName: getSettings().coolifyNames ? resourceName : null });
}
