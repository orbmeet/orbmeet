DROP INDEX `webhook_event_receipts_provider_event_unique_idx`;--> statement-breakpoint
DROP INDEX `webhook_event_receipts_provider_received_idx`;--> statement-breakpoint
DROP INDEX `webhook_event_receipts_provider_lease_idx`;--> statement-breakpoint
DROP INDEX `webhook_event_receipts_processed_idx`;--> statement-breakpoint
CREATE INDEX `users_deletion_started_at_id_idx` ON `users` (`deletion_started_at`,`id`) WHERE "users"."deletion_started_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `files_space_status_size_idx` ON `files` (`space_id`,`status`,`size`);--> statement-breakpoint
-- Reconcile any historical duplicate `whiteboard_pdf` handouts (keeping the
-- newest row per meeting) and enqueue superseded R2 objects for cleanup before
-- adding the partial unique index.
INSERT INTO `r2_object_cleanup_tasks` (`r2_key`, `not_before`, `attempts`, `last_error`, `created_at`, `updated_at`)
SELECT `ma`.`r2_key`, unixepoch() + 600, 0, NULL, unixepoch(), unixepoch()
FROM `meeting_artifacts` AS `ma`
WHERE `ma`.`type` = 'whiteboard_pdf'
  AND EXISTS (
    SELECT 1 FROM `meeting_artifacts` AS `newer`
    WHERE `newer`.`meeting_id` = `ma`.`meeting_id`
      AND `newer`.`type` = 'whiteboard_pdf'
      AND (
        `newer`.`created_at` > `ma`.`created_at`
        OR (`newer`.`created_at` = `ma`.`created_at` AND `newer`.`id` > `ma`.`id`)
      )
  )
ON CONFLICT (`r2_key`) DO NOTHING;--> statement-breakpoint
DELETE FROM `meeting_artifacts`
WHERE `type` = 'whiteboard_pdf'
  AND EXISTS (
    SELECT 1 FROM `meeting_artifacts` AS `newer`
    WHERE `newer`.`meeting_id` = `meeting_artifacts`.`meeting_id`
      AND `newer`.`type` = 'whiteboard_pdf'
      AND (
        `newer`.`created_at` > `meeting_artifacts`.`created_at`
        OR (`newer`.`created_at` = `meeting_artifacts`.`created_at` AND `newer`.`id` > `meeting_artifacts`.`id`)
      )
  );--> statement-breakpoint
CREATE UNIQUE INDEX `meeting_artifacts_whiteboard_pdf_unique_idx` ON `meeting_artifacts` (`meeting_id`) WHERE "meeting_artifacts"."type" = 'whiteboard_pdf';--> statement-breakpoint
CREATE INDEX `meeting_artifacts_meeting_size_idx` ON `meeting_artifacts` (`meeting_id`,`size`);--> statement-breakpoint
DROP TABLE `webhook_event_receipts`;--> statement-breakpoint
DROP TRIGGER IF EXISTS `whiteboard_revision_asset_references_authorized_asset_insert_check`;--> statement-breakpoint
DROP TRIGGER IF EXISTS `whiteboard_revision_asset_references_authorized_asset_update_check`;--> statement-breakpoint
CREATE TRIGGER `whiteboard_revision_asset_references_authorized_asset_insert_check`
BEFORE INSERT ON `whiteboard_revision_asset_references`
WHEN NOT EXISTS (
  SELECT 1
  FROM `whiteboard_revisions`
  INNER JOIN `whiteboard_assets`
    ON `whiteboard_assets`.`whiteboard_id` = `whiteboard_revisions`.`whiteboard_id`
   AND `whiteboard_assets`.`r2_key` = NEW.`r2_key`
   AND `whiteboard_assets`.`status` = 'committed'
  WHERE `whiteboard_revisions`.`id` = NEW.`revision_id`
)
AND NOT EXISTS (
  SELECT 1
  FROM `whiteboard_revisions`
  INNER JOIN `whiteboard_asset_references`
    ON `whiteboard_asset_references`.`whiteboard_id` = `whiteboard_revisions`.`whiteboard_id`
   AND `whiteboard_asset_references`.`r2_key` = NEW.`r2_key`
  WHERE `whiteboard_revisions`.`id` = NEW.`revision_id`
)
BEGIN
  SELECT RAISE(ABORT, 'a revision can only retain an authorized committed Whiteboard asset');
END;--> statement-breakpoint
CREATE TRIGGER `whiteboard_revision_asset_references_authorized_asset_update_check`
BEFORE UPDATE OF `revision_id`, `r2_key` ON `whiteboard_revision_asset_references`
WHEN NOT EXISTS (
  SELECT 1
  FROM `whiteboard_revisions`
  INNER JOIN `whiteboard_assets`
    ON `whiteboard_assets`.`whiteboard_id` = `whiteboard_revisions`.`whiteboard_id`
   AND `whiteboard_assets`.`r2_key` = NEW.`r2_key`
   AND `whiteboard_assets`.`status` = 'committed'
  WHERE `whiteboard_revisions`.`id` = NEW.`revision_id`
)
AND NOT EXISTS (
  SELECT 1
  FROM `whiteboard_revisions`
  INNER JOIN `whiteboard_asset_references`
    ON `whiteboard_asset_references`.`whiteboard_id` = `whiteboard_revisions`.`whiteboard_id`
   AND `whiteboard_asset_references`.`r2_key` = NEW.`r2_key`
  WHERE `whiteboard_revisions`.`id` = NEW.`revision_id`
)
BEGIN
  SELECT RAISE(ABORT, 'a revision can only retain an authorized committed Whiteboard asset');
END;--> statement-breakpoint
PRAGMA optimize;
