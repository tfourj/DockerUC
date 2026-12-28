ALTER TABLE `backups` ADD `verified_at` integer;--> statement-breakpoint
ALTER TABLE `backups` ADD `verify_result` text;--> statement-breakpoint
ALTER TABLE `backups` ADD `verify_error` text;--> statement-breakpoint
ALTER TABLE `backups` ADD `unpacked_size` integer;