CREATE UNIQUE INDEX `events_single_current` ON `events` ((1)) WHERE "events"."state" IN ('announced', 'active', 'finalizing');--> statement-breakpoint
CREATE UNIQUE INDEX `stages_single_open` ON `stages` ((1)) WHERE "stages"."state" = 'open';--> statement-breakpoint
CREATE UNIQUE INDEX `stages_event_position` ON `stages` (`event_id`,`position`);