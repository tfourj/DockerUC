import { Hono } from "hono";
import { requireSession, type AuthVars } from "../auth/middleware";
import { backupRoutes } from "./backups";
import { channelRoutes } from "./channels";
import { checkRoutes } from "./checks";
import { eventRoutes } from "./events";
import { imageRoutes } from "./images";
import { jobRoutes } from "./jobs";
import { logRoutes } from "./logs";
import { overviewRoutes } from "./overview";
import { registryRoutes } from "./registries";
import { groupRoutes } from "./groups";
import { scriptRoutes } from "./scripts";
import { securityRoutes } from "./security";
import { serverRoutes } from "./servers";
import { settingsRoutes } from "./settings";

/** Authenticated API used by the web UI. */
export const apiRoutes = new Hono<AuthVars>();

apiRoutes.use("*", requireSession);
apiRoutes.route("/overview", overviewRoutes);
apiRoutes.route("/servers", serverRoutes);
apiRoutes.route("/images", imageRoutes);
apiRoutes.route("/checks", checkRoutes);
apiRoutes.route("/backups", backupRoutes);
apiRoutes.route("/scripts", scriptRoutes);
apiRoutes.route("/registries", registryRoutes);
apiRoutes.route("/groups", groupRoutes);
apiRoutes.route("/events", eventRoutes);
apiRoutes.route("/channels", channelRoutes);
apiRoutes.route("/settings", settingsRoutes);
apiRoutes.route("/security", securityRoutes);
apiRoutes.route("/logs", logRoutes);
apiRoutes.route("/jobs", jobRoutes);
