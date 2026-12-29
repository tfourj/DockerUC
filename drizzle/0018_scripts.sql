CREATE TABLE `script_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`server_id` text NOT NULL,
	`project` text NOT NULL,
	`service` text NOT NULL,
	`backup_id` text,
	`phase` text NOT NULL,
	`plan` text NOT NULL,
	`stopped` text DEFAULT '[]' NOT NULL,
	`started_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`server_id`) REFERENCES `servers`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `scripts` (
	`id` text PRIMARY KEY NOT NULL,
	`server_id` text NOT NULL,
	`project` text NOT NULL,
	`service` text NOT NULL,
	`name` text NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`content` text NOT NULL,
	`last_run_at` integer,
	`last_error` text,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`server_id`) REFERENCES `servers`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `scripts_scope_idx` ON `scripts` (`server_id`,`project`);--> statement-breakpoint
ALTER TABLE `agents` ADD `backup_paths` text;--> statement-breakpoint
ALTER TABLE `backups` ADD `include` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE `backups` ADD `exclude` text DEFAULT '[]' NOT NULL;