CREATE TABLE `admin_rate_limits` (
	`key` text PRIMARY KEY NOT NULL,
	`attempts` integer NOT NULL,
	`expires_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `admin_rate_limits_expires` ON `admin_rate_limits` (`expires_at`);--> statement-breakpoint
CREATE TABLE `admin_security_settings` (
	`id` integer PRIMARY KEY NOT NULL,
	`options` text NOT NULL
);

--> statement-breakpoint
-- Discard old, potentially unbounded 8-hour guest login forms; authenticated sessions remain valid.
DELETE FROM admin_sessions WHERE authenticated = 0;
