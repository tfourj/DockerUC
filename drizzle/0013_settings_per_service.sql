CREATE TABLE `settings_groups` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`auto_update` integer,
	`backup_mode` text,
	`policy` text,
	`min_age_minutes` integer,
	`prereleases` integer DEFAULT false NOT NULL,
	`ignored` integer DEFAULT false NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `settings_groups_name_unique` ON `settings_groups` (`name`);--> statement-breakpoint
ALTER TABLE `images` ADD `newer` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE `service_updates` ADD `policy` text;--> statement-breakpoint
ALTER TABLE `service_updates` ADD `min_age_minutes` integer;--> statement-breakpoint
ALTER TABLE `service_updates` ADD `prereleases` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `service_updates` ADD `ignored` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `service_updates` ADD `group_id` text REFERENCES settings_groups(id) ON DELETE set null;--> statement-breakpoint
ALTER TABLE `service_updates` ADD `skipped` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
-- Settings were shared by all services with the same image.
INSERT INTO `service_updates` (`server_id`, `project`, `service`)
SELECT c.`server_id`, c.`project`, c.`service` FROM `containers` c JOIN `images` i ON i.`key` = c.`image_key`
WHERE i.`policy` IS NOT NULL OR i.`min_age_minutes` IS NOT NULL OR i.`prereleases` OR i.`ignored` OR i.`skipped` != '[]'
ON CONFLICT (`server_id`, `project`, `service`) DO NOTHING;--> statement-breakpoint
UPDATE `service_updates` SET
  `policy` = i.`policy`,
  `min_age_minutes` = i.`min_age_minutes`,
  `prereleases` = i.`prereleases`,
  `ignored` = i.`ignored`,
  `skipped` = i.`skipped`
FROM `containers` c JOIN `images` i ON i.`key` = c.`image_key`
WHERE c.`server_id` = `service_updates`.`server_id` AND c.`project` = `service_updates`.`project`
  AND c.`service` = `service_updates`.`service`;--> statement-breakpoint
UPDATE `images` SET `newer` = json_array(json_object('tag', `newest_tag`, 'since', `newest_since`))
WHERE `newest_tag` IS NOT NULL;--> statement-breakpoint
UPDATE `images` SET `newer` = json_insert(`newer`, '$[#]', json_object('tag', `newest_major`, 'since', `major_since`))
WHERE `newest_major` IS NOT NULL;
