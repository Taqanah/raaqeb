ALTER TABLE `heartbeats` ADD `duration_ms` integer;--> statement-breakpoint
ALTER TABLE `monitors` ADD `heartbeat_started_at` integer;