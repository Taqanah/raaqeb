ALTER TABLE "certificate_records" ADD COLUMN "intermediate_subject" text;--> statement-breakpoint
ALTER TABLE "certificate_records" ADD COLUMN "intermediate_valid_from" bigint;--> statement-breakpoint
ALTER TABLE "certificate_records" ADD COLUMN "intermediate_valid_to" bigint;