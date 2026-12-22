ALTER TABLE `monitors` ADD `source` text;--> statement-breakpoint
ALTER TABLE `monitors` ADD `source_key` text;--> statement-breakpoint
CREATE UNIQUE INDEX `monitors_source_key` ON `monitors` (`source`,`source_key`);