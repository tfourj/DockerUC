ALTER TABLE `images` RENAME COLUMN `min_age_days` TO `min_age_minutes`;--> statement-breakpoint
UPDATE `images` SET `min_age_minutes` = `min_age_minutes` * 1440;--> statement-breakpoint
UPDATE `settings`
SET `value` = json_remove(json_set(`value`, '$.minAgeMinutes', json_extract(`value`, '$.minAgeDays') * 1440), '$.minAgeDays')
WHERE `key` = 'app' AND json_type(`value`, '$.minAgeDays') = 'integer';
