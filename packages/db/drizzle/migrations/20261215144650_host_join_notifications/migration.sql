ALTER TABLE `users` ADD `notify_on_meeting_join` integer DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE `meeting_links` ADD `host_notified_at` integer;--> statement-breakpoint
PRAGMA optimize;
