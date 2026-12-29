import { checkBackups } from "../backups/jobs";
import { checkUpdateScripts } from "../images/updates";
import { createLogger } from "../logger";

const log = createLogger("scripts");
const CHECK_MS = 60_000;

/** Finds scripts that a restart or a lost agent interrupted. */
export function startScriptChecks() {
  const check = () => {
    try {
      checkUpdateScripts();
      checkBackups();
    } catch (error) {
      log.error("could not check scripts", { error });
    }
  };
  check();
  setInterval(check, CHECK_MS);
}
