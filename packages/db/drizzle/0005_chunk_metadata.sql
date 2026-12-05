ALTER TABLE "chunks" ADD COLUMN "heading_path" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "chunks" ADD COLUMN "token_count" integer NOT NULL;