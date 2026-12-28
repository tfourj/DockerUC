ALTER TABLE `servers` ADD `excluded_images` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE `servers` ADD `excluded_containers` text DEFAULT '[]' NOT NULL;