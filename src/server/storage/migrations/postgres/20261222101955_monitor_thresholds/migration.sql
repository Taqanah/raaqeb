ALTER TABLE "monitors" ADD COLUMN "failure_threshold" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "monitors" ADD COLUMN "success_threshold" integer DEFAULT 1 NOT NULL;