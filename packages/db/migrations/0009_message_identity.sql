ALTER TABLE "messages" DROP CONSTRAINT "messages_engine_id_key";--> statement-breakpoint
-- The sender of a direct message is the chat; the new identity needs it filled.
UPDATE "messages" SET "from_jid" = "chat_id" WHERE "direction" = 'inbound' AND "from_jid" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "messages_inbound_identity_key" ON "messages" USING btree ("org_id","session_id","chat_id","from_jid","engine_message_id") WHERE "messages"."direction" = 'inbound';--> statement-breakpoint
CREATE UNIQUE INDEX "messages_outbound_identity_key" ON "messages" USING btree ("org_id","session_id","engine_message_id") WHERE "messages"."direction" = 'outbound';--> statement-breakpoint
CREATE INDEX "messages_engine_id_idx" ON "messages" USING btree ("session_id","engine_message_id");