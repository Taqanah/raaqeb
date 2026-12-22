ALTER TABLE "heartbeats" ADD COLUMN "duration_ms" integer;--> statement-breakpoint
ALTER TABLE "monitors" ADD COLUMN "heartbeat_started_at" bigint;