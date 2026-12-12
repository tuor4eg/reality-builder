CREATE TABLE `images` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`data` blob NOT NULL,
	`mime_type` text NOT NULL,
	`width` integer NOT NULL,
	`height` integer NOT NULL,
	`byte_size` integer NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE `events` ADD `image_id` integer REFERENCES images(id);--> statement-breakpoint
ALTER TABLE `events` ADD `final_image_id` integer REFERENCES images(id);--> statement-breakpoint
ALTER TABLE `mailings` ADD `image_id` integer REFERENCES images(id) ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE `stages` ADD `image_id` integer REFERENCES images(id);