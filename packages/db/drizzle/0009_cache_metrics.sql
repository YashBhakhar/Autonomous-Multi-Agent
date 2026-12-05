ALTER TABLE "jobs" ADD COLUMN "cache_status" text;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "cache_similarity" real;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "cache_threshold" real;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "cache_blocked_by" text;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "cache_candidate_job_id" uuid;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "cache_lookup_ms" integer;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "tokens_saved" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "query_cache" ADD COLUMN "content_hash" text;--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_cache_candidate_job_id_jobs_id_fk" FOREIGN KEY ("cache_candidate_job_id") REFERENCES "public"."jobs"("id") ON DELETE set null ON UPDATE no action;