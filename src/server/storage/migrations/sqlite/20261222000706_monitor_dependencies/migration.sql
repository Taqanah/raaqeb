CREATE TABLE `monitor_dependencies` (
	`monitor_id` text NOT NULL,
	`depends_on_id` text NOT NULL,
	CONSTRAINT `monitor_dependencies_pk` PRIMARY KEY(`monitor_id`, `depends_on_id`),
	CONSTRAINT `fk_monitor_dependencies_monitor_id_monitors_id_fk` FOREIGN KEY (`monitor_id`) REFERENCES `monitors`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_monitor_dependencies_depends_on_id_monitors_id_fk` FOREIGN KEY (`depends_on_id`) REFERENCES `monitors`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX `monitor_dependencies_depends_on_id` ON `monitor_dependencies` (`depends_on_id`);