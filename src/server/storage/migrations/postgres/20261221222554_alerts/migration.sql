CREATE TABLE "alerts" (
	"monitor_id" text,
	"alert_key" text,
	"opened_at" bigint NOT NULL,
	"message" text,
	CONSTRAINT "alerts_pkey" PRIMARY KEY("monitor_id","alert_key")
);
--> statement-breakpoint
ALTER TABLE "alerts" ADD CONSTRAINT "alerts_monitor_id_monitors_id_fkey" FOREIGN KEY ("monitor_id") REFERENCES "monitors"("id") ON DELETE CASCADE;