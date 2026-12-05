CREATE TABLE "query_cache" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"query_text" text NOT NULL,
	"query_embedding" vector(768) NOT NULL,
	"embedding_model" text NOT NULL,
	"job_id" uuid NOT NULL,
	"url_key" text,
	"expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "query_cache" ADD CONSTRAINT "query_cache_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "query_cache_embedding_hnsw_idx" ON "query_cache" USING hnsw ("query_embedding" vector_cosine_ops);--> statement-breakpoint
CREATE UNIQUE INDEX "query_cache_job_id_idx" ON "query_cache" USING btree ("job_id");--> statement-breakpoint
CREATE INDEX "query_cache_expires_at_idx" ON "query_cache" USING btree ("expires_at");