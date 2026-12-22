CREATE TABLE "monitor_dependencies" (
	"monitor_id" text,
	"depends_on_id" text,
	CONSTRAINT "monitor_dependencies_pkey" PRIMARY KEY("monitor_id","depends_on_id")
);
--> statement-breakpoint
CREATE INDEX "monitor_dependencies_depends_on_id" ON "monitor_dependencies" ("depends_on_id");--> statement-breakpoint
ALTER TABLE "monitor_dependencies" ADD CONSTRAINT "monitor_dependencies_monitor_id_monitors_id_fkey" FOREIGN KEY ("monitor_id") REFERENCES "monitors"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "monitor_dependencies" ADD CONSTRAINT "monitor_dependencies_depends_on_id_monitors_id_fkey" FOREIGN KEY ("depends_on_id") REFERENCES "monitors"("id") ON DELETE CASCADE;