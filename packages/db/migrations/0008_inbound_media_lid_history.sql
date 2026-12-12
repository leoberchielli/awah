ALTER TABLE "messages" ADD COLUMN "chat_id_alt" text;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "from_jid_alt" text;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "from_phone" text;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "push_name" text;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "quoted_engine_message_id" text;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "media_file_name" text;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "media_sha256" text;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "from_history" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "announced_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "messages_from_phone_idx" ON "messages" USING btree ("org_id","from_phone","occurred_at");