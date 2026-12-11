CREATE TABLE `events` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`slug` text NOT NULL,
	`title` text NOT NULL,
	`description` text NOT NULL,
	`timezone` text NOT NULL,
	`starts_at` integer NOT NULL,
	`ends_at` integer NOT NULL,
	`publication_at` integer NOT NULL,
	`state` text DEFAULT 'draft' NOT NULL,
	`paused` integer DEFAULT false NOT NULL,
	`auto_publish` integer DEFAULT true NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `events_slug_unique` ON `events` (`slug`);--> statement-breakpoint
CREATE TABLE `stages` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`event_id` integer NOT NULL,
	`position` integer NOT NULL,
	`title` text NOT NULL,
	`description` text NOT NULL,
	`task` text NOT NULL,
	`example` text,
	`max_length` integer DEFAULT 150 NOT NULL,
	`opens_at` integer NOT NULL,
	`closes_at` integer NOT NULL,
	`opened_at` integer,
	`closed_at` integer,
	`state` text DEFAULT 'pending' NOT NULL,
	`auto_publish` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`event_id`) REFERENCES `events`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TRIGGER stages_no_overlap_insert BEFORE INSERT ON stages
WHEN EXISTS (SELECT 1 FROM stages WHERE event_id = NEW.event_id AND opens_at < NEW.closes_at AND closes_at > NEW.opens_at)
BEGIN SELECT RAISE(ABORT, 'Overlapping stages'); END;
--> statement-breakpoint
CREATE TRIGGER stages_no_overlap_update BEFORE UPDATE OF opens_at, closes_at, event_id ON stages
WHEN EXISTS (SELECT 1 FROM stages WHERE event_id = NEW.event_id AND id <> NEW.id AND opens_at < NEW.closes_at AND closes_at > NEW.opens_at)
BEGIN SELECT RAISE(ABORT, 'Overlapping stages'); END;
