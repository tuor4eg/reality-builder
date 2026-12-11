CREATE TABLE `vk_inbox` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`event_id` text NOT NULL,
	`update` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `vk_inbox_event` ON `vk_inbox` (`event_id`);--> statement-breakpoint
CREATE TABLE `vk_settings` (
	`id` integer PRIMARY KEY NOT NULL,
	`enabled` integer DEFAULT false NOT NULL,
	`group_id` integer,
	`ts` text DEFAULT '' NOT NULL,
	`options` text NOT NULL
);
