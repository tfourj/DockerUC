CREATE TABLE `backup_schedules` (
	`id` text PRIMARY KEY NOT NULL,
	`server_id` text NOT NULL,
	`project` text NOT NULL,
	`service` text NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`time` text NOT NULL,
	`stop` integer NOT NULL,
	`folders` integer NOT NULL,
	`keep_last` integer NOT NULL,
	`keep_daily` integer NOT NULL,
	`keep_weekly` integer NOT NULL,
	`keep_monthly` integer NOT NULL,
	`handled_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`error` text,
	`notified` integer DEFAULT false NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`server_id`) REFERENCES `servers`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `backup_schedules_scope_idx` ON `backup_schedules` (`server_id`,`project`,`service`);--> statement-breakpoint
ALTER TABLE `backups` ADD `index_chunks` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `backups` ADD `scheduled` integer DEFAULT false NOT NULL;