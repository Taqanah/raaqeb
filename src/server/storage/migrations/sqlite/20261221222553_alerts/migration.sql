CREATE TABLE `alerts` (
	`monitor_id` text NOT NULL,
	`alert_key` text NOT NULL,
	`opened_at` integer NOT NULL,
	`message` text,
	CONSTRAINT `alerts_pk` PRIMARY KEY(`monitor_id`, `alert_key`),
	CONSTRAINT `fk_alerts_monitor_id_monitors_id_fk` FOREIGN KEY (`monitor_id`) REFERENCES `monitors`(`id`) ON DELETE CASCADE
);
