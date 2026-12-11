CREATE TABLE `submission_drafts` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`participant_id` integer NOT NULL,
	`stage_id` integer NOT NULL,
	`text` text NOT NULL,
	`revision` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`participant_id`) REFERENCES `participants`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`stage_id`) REFERENCES `stages`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `submission_drafts_participant_stage` ON `submission_drafts` (`participant_id`,`stage_id`);--> statement-breakpoint
CREATE TABLE `submissions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`participant_id` integer NOT NULL,
	`stage_id` integer NOT NULL,
	`text` text NOT NULL,
	`status` text DEFAULT 'accepted' NOT NULL,
	`confirmed_at` integer NOT NULL,
	`excluded_at` integer,
	`exclusion_reason` text,
	FOREIGN KEY (`participant_id`) REFERENCES `participants`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`stage_id`) REFERENCES `stages`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `submissions_participant_stage` ON `submissions` (`participant_id`,`stage_id`);--> statement-breakpoint
CREATE INDEX `submissions_stage_status` ON `submissions` (`stage_id`,`status`);--> statement-breakpoint
ALTER TABLE `bot_actions` ADD `stage_id` integer REFERENCES stages(id);--> statement-breakpoint
ALTER TABLE `bot_actions` ADD `draft_id` integer REFERENCES submission_drafts(id) ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE `bot_actions` ADD `draft_revision` integer;--> statement-breakpoint
CREATE TRIGGER submissions_immutable BEFORE UPDATE OF participant_id, stage_id, text, confirmed_at ON submissions
BEGIN SELECT RAISE(ABORT, 'Confirmed submissions are immutable'); END;
--> statement-breakpoint
CREATE TRIGGER submissions_no_delete BEFORE DELETE ON submissions
BEGIN SELECT RAISE(ABORT, 'Confirmed submissions cannot be deleted'); END;
