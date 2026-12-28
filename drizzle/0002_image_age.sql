ALTER TABLE `images` ADD `digest_since` integer;--> statement-breakpoint
ALTER TABLE `images` ADD `newest_since` integer;--> statement-breakpoint
ALTER TABLE `images` ADD `prereleases` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `images` ADD `min_age_days` integer;