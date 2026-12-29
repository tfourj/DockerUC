CREATE TABLE `check_runs` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`reason` text NOT NULL,
	`started_at` integer NOT NULL,
	`finished_at` integer NOT NULL,
	`images` integer NOT NULL,
	`changed` integer NOT NULL,
	`failures` text DEFAULT '[]' NOT NULL
);
--> statement-breakpoint
CREATE INDEX `check_runs_finished_idx` ON `check_runs` (`finished_at`);