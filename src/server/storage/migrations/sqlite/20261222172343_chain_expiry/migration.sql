ALTER TABLE `certificate_records` ADD `intermediate_subject` text;--> statement-breakpoint
ALTER TABLE `certificate_records` ADD `intermediate_valid_from` integer;--> statement-breakpoint
ALTER TABLE `certificate_records` ADD `intermediate_valid_to` integer;