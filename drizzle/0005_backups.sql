CREATE TABLE `backups` (
	`id` text PRIMARY KEY NOT NULL,
	`server_id` text,
	`server_name` text NOT NULL,
	`project` text NOT NULL,
	`service` text NOT NULL,
	`status` text NOT NULL,
	`path` text NOT NULL,
	`chunks` integer DEFAULT 0 NOT NULL,
	`size` integer DEFAULT 0 NOT NULL,
	`stop` integer NOT NULL,
	`sources` text DEFAULT '[]' NOT NULL,
	`skipped` text DEFAULT '[]' NOT NULL,
	`images` text NOT NULL,
	`update` text,
	`error` text,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`active_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`finished_at` integer,
	`restored_at` integer,
	`restore_error` text,
	FOREIGN KEY (`server_id`) REFERENCES `servers`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `backups_server_idx` ON `backups` (`server_id`,`project`);--> statement-breakpoint
ALTER TABLE `agents` ADD `can_control` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `agents` ADD `can_backup` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `servers` ADD `backup_mode` text DEFAULT 'off' NOT NULL;--> statement-breakpoint
ALTER TABLE `servers` ADD `backup_folders` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `service_updates` ADD `backup_mode` text;--> statement-breakpoint
UPDATE `channels` SET `events` = json_insert(`events`, '$[#]', 'backup_failed') WHERE `events` LIKE '%"container_update_failed"%';
