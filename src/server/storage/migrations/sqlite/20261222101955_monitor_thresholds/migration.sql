ALTER TABLE `monitors` ADD `failure_threshold` integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE `monitors` ADD `success_threshold` integer DEFAULT 1 NOT NULL;