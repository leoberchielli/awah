ALTER TABLE "messages" ADD COLUMN "content_purged_at" timestamp with time zone;--> statement-breakpoint
-- Rows the old purge erased look like "keep forever" with nothing in them.
-- A media row in that state was erased (or born under retention 0): mark it,
-- so a redelivered copy cannot bring its descriptor back.
UPDATE "messages" SET "content_purged_at" = "updated_at"
WHERE "content_expires_at" IS NULL AND "body" IS NULL AND "media_ref" IS NULL
  AND "media_mime_type" IS NOT NULL;
