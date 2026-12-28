ALTER TABLE `containers` ADD `notified` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE `images` ADD `newest_major` text;--> statement-breakpoint
ALTER TABLE `images` ADD `major_since` integer;--> statement-breakpoint
ALTER TABLE `images` ADD `skipped` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
UPDATE `containers` SET `notified` = json_array(`notified_target`) WHERE `notified_target` IS NOT NULL;--> statement-breakpoint
UPDATE `images` SET `skipped` = json_array(`skipped_target`) WHERE `skipped_target` IS NOT NULL;--> statement-breakpoint
ALTER TABLE `containers` DROP COLUMN `notified_target`;--> statement-breakpoint
ALTER TABLE `images` DROP COLUMN `skipped_target`;