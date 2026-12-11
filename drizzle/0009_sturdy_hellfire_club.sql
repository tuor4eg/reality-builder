CREATE TABLE `public_settings` (
	`id` integer PRIMARY KEY NOT NULL,
	`refresh_seconds` integer DEFAULT 30 NOT NULL,
	`site_url` text DEFAULT '' NOT NULL
);
--> statement-breakpoint
CREATE TABLE `public_transport_links` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`name` text NOT NULL,
	`url` text NOT NULL,
	`position` integer NOT NULL,
	`enabled` integer DEFAULT true NOT NULL
);
