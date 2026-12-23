CREATE TABLE `maintenance_covers` (
	`window_id` text PRIMARY KEY,
	`ends_at` integer NOT NULL,
	`spans` text NOT NULL
);
