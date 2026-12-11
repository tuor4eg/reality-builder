CREATE TABLE `llm_daily_usage` (
	`day` text PRIMARY KEY NOT NULL,
	`requests` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `llm_moderation_cache` (
	`key` text PRIMARY KEY NOT NULL,
	`event_id` integer NOT NULL,
	`accepted` integer NOT NULL,
	`reason` text,
	`expires_at` integer,
	FOREIGN KEY (`event_id`) REFERENCES `events`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `llm_moderation_usage` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`participant_id` integer NOT NULL,
	`stage_id` integer NOT NULL,
	`checks` integer NOT NULL,
	`rejected` integer NOT NULL,
	FOREIGN KEY (`participant_id`) REFERENCES `participants`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`stage_id`) REFERENCES `stages`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `llm_moderation_usage_user_stage` ON `llm_moderation_usage` (`participant_id`,`stage_id`);--> statement-breakpoint
CREATE TABLE `llm_rejected_answers` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`participant_id` integer NOT NULL,
	`stage_id` integer NOT NULL,
	`text` text NOT NULL,
	`reason` text NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	FOREIGN KEY (`participant_id`) REFERENCES `participants`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`stage_id`) REFERENCES `stages`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `llm_rejected_answers_expires` ON `llm_rejected_answers` (`expires_at`);--> statement-breakpoint
CREATE TABLE `llm_settings` (
	`id` integer PRIMARY KEY NOT NULL,
	`revision` integer NOT NULL,
	`connection` text NOT NULL,
	`profiles` text NOT NULL,
	`moderation` text NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE `events` ADD `moderation_instructions` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `submission_drafts` ADD `validation_key` text;