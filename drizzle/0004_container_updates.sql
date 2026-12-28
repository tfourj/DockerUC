CREATE TABLE `service_updates` (
	`server_id` text NOT NULL,
	`project` text NOT NULL,
	`service` text NOT NULL,
	`auto_update` integer,
	`status` text,
	`target` text,
	`error` text,
	`notified_target` text,
	`changed_at` integer,
	PRIMARY KEY(`server_id`, `project`, `service`),
	FOREIGN KEY (`server_id`) REFERENCES `servers`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `agents` ADD `can_update` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `commands` ADD `payload` text;--> statement-breakpoint
ALTER TABLE `servers` ADD `auto_update` integer DEFAULT false NOT NULL;--> statement-breakpoint
UPDATE `channels` SET `events` = json_insert(`events`, '$[#]', 'container_update_failed') WHERE `events` LIKE '%"image_check_failed"%';
