CREATE TABLE `event_results` (
	`event_id` integer PRIMARY KEY NOT NULL,
	`instructions` text DEFAULT '' NOT NULL,
	`auto_publish` integer DEFAULT false NOT NULL,
	`revision` integer DEFAULT 1 NOT NULL,
	`state` text DEFAULT 'pending' NOT NULL,
	`work` text,
	`published` text,
	`attempts` integer DEFAULT 0 NOT NULL,
	`not_before` integer DEFAULT 0 NOT NULL,
	`lease_owner` text,
	`lease_until` integer,
	`error` text,
	FOREIGN KEY (`event_id`) REFERENCES `events`(`id`) ON UPDATE no action ON DELETE no action
);
