ALTER TABLE "outages" ADD COLUMN "announced_at" bigint;--> statement-breakpoint
-- An outage from before this column was announced when it opened: its reminders and its recovered notification go on.
UPDATE "outages" SET "announced_at" = "started_at";