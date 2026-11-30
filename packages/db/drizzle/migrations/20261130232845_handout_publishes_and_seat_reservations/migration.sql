CREATE TABLE `organization_seat_reservations` (
	`organization_id` text PRIMARY KEY NOT NULL,
	`subscription_id` text NOT NULL,
	`purchased_from_seats` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT `fk_organization_seat_reservations_organization_id_organizations_id_fk` FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON DELETE CASCADE,
	CONSTRAINT "organization_seat_reservations_subscription_id_length_check" CHECK(length("subscription_id") <= 255 AND length(trim("subscription_id")) BETWEEN 1 AND 255),
	CONSTRAINT "organization_seat_reservations_purchased_from_seats_check" CHECK("purchased_from_seats" >= 1),
	CONSTRAINT "organization_seat_reservations_updated_after_created_check" CHECK("updated_at" >= "created_at")
);
--> statement-breakpoint
CREATE TABLE `meeting_handout_publishes` (
	`upload_id` text PRIMARY KEY NOT NULL,
	`meeting_id` text NOT NULL,
	`published_at` integer NOT NULL,
	CONSTRAINT `fk_meeting_handout_publishes_meeting_id_meetings_id_fk` FOREIGN KEY (`meeting_id`) REFERENCES `meetings`(`id`) ON DELETE CASCADE,
	CONSTRAINT "meeting_handout_publishes_upload_id_length_check" CHECK(length("upload_id") <= 64 AND length(trim("upload_id")) BETWEEN 1 AND 64)
);
--> statement-breakpoint
CREATE INDEX `meeting_handout_publishes_meeting_idx` ON `meeting_handout_publishes` (`meeting_id`);
--> statement-breakpoint
PRAGMA optimize;