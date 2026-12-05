CREATE INDEX `billing_subscriptions_org_status_idx` ON `billing_subscriptions` (`organization_id`,`status`,`plan`) WHERE "billing_subscriptions"."organization_id" is not null;--> statement-breakpoint
CREATE INDEX `billing_subscriptions_user_status_idx` ON `billing_subscriptions` (`user_id`,`status`,`plan`) WHERE "billing_subscriptions"."user_id" is not null;--> statement-breakpoint
CREATE INDEX `space_members_space_admin_idx` ON `space_members` (`space_id`) WHERE "space_members"."role" = 'admin';--> statement-breakpoint
CREATE INDEX `meetings_space_status_ended_idx` ON `meetings` (`space_id`,`status`,`ended_at`,`id`);--> statement-breakpoint
CREATE INDEX `meetings_open_updated_at_idx` ON `meetings` (`updated_at`) WHERE "meetings"."status" = 'open';--> statement-breakpoint
CREATE INDEX `meeting_whiteboards_last_shared_snapshot_idx` ON `meeting_whiteboards` (`last_shared_snapshot_r2_key`) WHERE "meeting_whiteboards"."last_shared_snapshot_r2_key" is not null;--> statement-breakpoint
CREATE INDEX `whiteboard_asset_references_r2_key_idx` ON `whiteboard_asset_references` (`r2_key`);--> statement-breakpoint
CREATE INDEX `whiteboard_assets_space_status_size_idx` ON `whiteboard_assets` (`space_id`,`status`,`size`);--> statement-breakpoint
PRAGMA optimize;