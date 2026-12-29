ALTER TABLE `images` ADD `digest_seen_at` integer;--> statement-breakpoint
ALTER TABLE `images` ADD `builds` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
UPDATE `images` SET `digest_seen_at` = `checked_at` WHERE `digest` IS NOT NULL AND `failures` = 0;
