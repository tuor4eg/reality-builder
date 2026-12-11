CREATE TABLE `published_stage_results` (
	`stage_id` integer PRIMARY KEY NOT NULL,
	`source_hash` text NOT NULL,
	`full` text NOT NULL,
	`short` text NOT NULL,
	`published_at` integer NOT NULL,
	`source_count` integer NOT NULL,
	`meaning_count` integer NOT NULL,
	FOREIGN KEY (`stage_id`) REFERENCES `stages`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `result_item_meanings` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`item_id` integer NOT NULL,
	`meaning_id` integer NOT NULL,
	FOREIGN KEY (`item_id`) REFERENCES `result_items`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`meaning_id`) REFERENCES `result_meanings`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `result_item_meanings_pair` ON `result_item_meanings` (`item_id`,`meaning_id`);--> statement-breakpoint
CREATE TABLE `result_items` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`stage_id` integer NOT NULL,
	`key` text NOT NULL,
	`part` integer NOT NULL,
	`text` text NOT NULL,
	FOREIGN KEY (`stage_id`) REFERENCES `published_stage_results`(`stage_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `result_items_key` ON `result_items` (`stage_id`,`key`);--> statement-breakpoint
CREATE TABLE `result_meaning_sources` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`meaning_id` integer NOT NULL,
	`source_id` integer NOT NULL,
	FOREIGN KEY (`meaning_id`) REFERENCES `result_meanings`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`source_id`) REFERENCES `result_sources`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `result_meaning_sources_pair` ON `result_meaning_sources` (`meaning_id`,`source_id`);--> statement-breakpoint
CREATE TABLE `result_meanings` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`stage_id` integer NOT NULL,
	`key` text NOT NULL,
	`text` text NOT NULL,
	FOREIGN KEY (`stage_id`) REFERENCES `published_stage_results`(`stage_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `result_meanings_key` ON `result_meanings` (`stage_id`,`key`);--> statement-breakpoint
CREATE TABLE `result_sources` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`stage_id` integer NOT NULL,
	`submission_id` integer NOT NULL,
	`text` text NOT NULL,
	FOREIGN KEY (`stage_id`) REFERENCES `published_stage_results`(`stage_id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`submission_id`) REFERENCES `submissions`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `result_sources_submission` ON `result_sources` (`stage_id`,`submission_id`);--> statement-breakpoint
CREATE TABLE `stage_result_jobs` (
	`stage_id` integer PRIMARY KEY NOT NULL,
	`state` text NOT NULL,
	`work` text NOT NULL,
	`attempts` integer NOT NULL,
	`requests` integer NOT NULL,
	`prompt_tokens` integer NOT NULL,
	`completion_tokens` integer NOT NULL,
	`usage_complete` integer NOT NULL,
	`error` text,
	`not_before` integer NOT NULL,
	`lease_owner` text,
	`lease_until` integer,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`stage_id`) REFERENCES `stages`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `stage_result_operations` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`stage_id` integer NOT NULL,
	`key` text NOT NULL,
	`kind` text NOT NULL,
	`output` text NOT NULL,
	FOREIGN KEY (`stage_id`) REFERENCES `stage_result_jobs`(`stage_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `stage_result_operations_key` ON `stage_result_operations` (`stage_id`,`key`);--> statement-breakpoint
ALTER TABLE `events` ADD `aggregation_instructions` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `events` ADD `generation_instructions` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `events` ADD `summarization_instructions` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `events` ADD `review_instructions` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `llm_settings` ADD `processing` text;