CREATE TABLE `telegram_channels` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`name` text NOT NULL,
	`destination` text NOT NULL,
	`enabled` integer DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE `telegram_inbox` (
	`id` integer PRIMARY KEY NOT NULL,
	`update` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `telegram_settings` (
	`id` integer PRIMARY KEY NOT NULL,
	`enabled` integer DEFAULT false NOT NULL,
	`offset` integer DEFAULT 0 NOT NULL,
	`options` text NOT NULL
);
