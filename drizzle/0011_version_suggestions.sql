-- Newer versions used to be sent as updates, so the same channels get them.
UPDATE `channels` SET `events` = json_insert(`events`, '$[#]', 'version_available') WHERE `events` LIKE '%"update_available"%';--> statement-breakpoint
-- They keep the look of the template for updates.
UPDATE `settings` SET `value` = json_set(`value`,
  '$.templates.version_available.title',
  replace(replace(json_extract(`value`, '$.templates.update_available.title'), 'Updates', 'Suggestions'), '🆕', '💡'),
  '$.templates.version_available.body',
  replace(replace(json_extract(`value`, '$.templates.update_available.body'), 'Updates', 'Suggestions'), '🆕', '💡'))
WHERE `key` = 'app' AND json_type(`value`, '$.templates.update_available') = 'object';
