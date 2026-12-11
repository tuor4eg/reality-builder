CREATE TABLE `event_mailing_policies` (
	`event_id` integer PRIMARY KEY NOT NULL,
	`policy` text NOT NULL,
	FOREIGN KEY (`event_id`) REFERENCES `events`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `mailing_deliveries` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`mailing_id` integer NOT NULL,
	`participant_id` integer,
	`channel_id` integer,
	`transport` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`not_before` integer NOT NULL,
	`last_error` text DEFAULT '' NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`mailing_id`) REFERENCES `mailings`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`participant_id`) REFERENCES `participants`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `mailing_delivery_participant` ON `mailing_deliveries` (`mailing_id`,`participant_id`) WHERE "mailing_deliveries"."participant_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `mailing_delivery_channel` ON `mailing_deliveries` (`mailing_id`,`channel_id`) WHERE "mailing_deliveries"."channel_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `mailing_delivery_claim` ON `mailing_deliveries` (`status`,`transport`,`not_before`);--> statement-breakpoint
CREATE TABLE `mailing_result_notices` (
	`stage_id` integer PRIMARY KEY NOT NULL,
	`mailing_id` integer NOT NULL,
	`mode` text NOT NULL,
	FOREIGN KEY (`mailing_id`) REFERENCES `mailings`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `mailing_settings` (
	`id` integer PRIMARY KEY NOT NULL,
	`paused` integer DEFAULT false NOT NULL,
	`options` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `mailing_templates` (
	`key` text PRIMARY KEY NOT NULL,
	`body` text NOT NULL,
	`action_label` text DEFAULT '' NOT NULL,
	`result_label` text DEFAULT '' NOT NULL
);
--> statement-breakpoint
CREATE TABLE `mailings` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`kind` text NOT NULL,
	`audience` text NOT NULL,
	`event_id` integer,
	`stage_id` integer,
	`source_key` text,
	`text` text NOT NULL,
	`event_url` text DEFAULT '' NOT NULL,
	`result_url` text DEFAULT '' NOT NULL,
	`action_label` text DEFAULT '' NOT NULL,
	`result_label` text DEFAULT '' NOT NULL,
	`directions` text NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`event_id`) REFERENCES `events`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `mailings_source_key` ON `mailings` (`source_key`);