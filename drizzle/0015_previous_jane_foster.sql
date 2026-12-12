CREATE TABLE `bot_reply_overrides` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`event_id` integer,
	`key` text NOT NULL,
	`value` text NOT NULL,
	FOREIGN KEY (`event_id`) REFERENCES `events`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `bot_reply_global_key` ON `bot_reply_overrides` (`key`) WHERE "bot_reply_overrides"."event_id" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `bot_reply_event_key` ON `bot_reply_overrides` (`event_id`,`key`);