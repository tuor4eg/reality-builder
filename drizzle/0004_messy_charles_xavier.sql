CREATE TABLE `bot_actions` (
	`token_hash` text PRIMARY KEY NOT NULL,
	`participant_id` integer NOT NULL,
	`event_id` integer,
	`action` text NOT NULL,
	`expires_at` integer NOT NULL,
	FOREIGN KEY (`participant_id`) REFERENCES `participants`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`event_id`) REFERENCES `events`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `bot_actions_expires` ON `bot_actions` (`expires_at`);--> statement-breakpoint
CREATE TABLE `event_participants` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`event_id` integer NOT NULL,
	`participant_id` integer NOT NULL,
	`joined_at` integer NOT NULL,
	`notifications` integer DEFAULT true NOT NULL,
	FOREIGN KEY (`event_id`) REFERENCES `events`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`participant_id`) REFERENCES `participants`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `event_participants_event_user` ON `event_participants` (`event_id`,`participant_id`);--> statement-breakpoint
CREATE INDEX `event_participants_user` ON `event_participants` (`participant_id`);--> statement-breakpoint
CREATE TABLE `participants` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`transport` text NOT NULL,
	`external_user_id` text NOT NULL,
	`display_name` text,
	`announcements` integer DEFAULT false NOT NULL,
	`blocked` integer DEFAULT false NOT NULL,
	`registered_at` integer NOT NULL,
	`last_active_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `participants_transport_user` ON `participants` (`transport`,`external_user_id`);--> statement-breakpoint
ALTER TABLE `events` ADD `welcome_message` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `events` ADD `participation_rules` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `events` ADD `information_url` text;