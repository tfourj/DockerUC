ALTER TABLE `agents` ADD `disconnect_notified` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `service_updates` ADD `notified` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
-- Agents that are gone were reported before.
UPDATE `agents` SET `disconnect_notified` = NOT `connected`;--> statement-breakpoint
INSERT INTO `service_updates` (`server_id`, `project`, `service`, `notified`)
SELECT `server_id`, `project`, `service`, `notified` FROM `containers` WHERE `notified` != '[]'
ON CONFLICT (`server_id`, `project`, `service`) DO UPDATE SET `notified` = excluded.`notified`;--> statement-breakpoint
ALTER TABLE `containers` DROP COLUMN `notified`;