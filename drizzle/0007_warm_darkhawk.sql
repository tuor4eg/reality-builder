ALTER TABLE `llm_moderation_cache` ADD `created_at` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `llm_moderation_usage` ADD `pending` integer DEFAULT 0 NOT NULL;