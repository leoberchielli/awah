import {
  and,
  type Database,
  eq,
  type MessageStatus,
  type MessageType,
  or,
  schema,
  sql,
} from '@awah/db'
import { isStatusAdvance } from '../engines/baileys/mapping'
import type { InboundMedia } from '../engines/types'
import { encrypt } from '../lib/crypto'
import { applyRetention, type RetentionResolver } from './retention'

export interface RecordMessageInput {
  orgId: string
  sessionId: string
  chatId: string
  engineMessageId: string
  direction: 'inbound' | 'outbound'
  type: MessageType
  body: string | null
  fromJid?: string | null
  toJid?: string | null
  outboxId?: string | null
  status: MessageStatus
  occurredAt: Date
  chatIdAlt?: string | null
  fromJidAlt?: string | null
  fromPhone?: string | null
  pushName?: string | null
  quotedEngineMessageId?: string | null
  fromHistory?: boolean
  /** Inbound media. Its descriptor is sealed with `encryptionKey` before writing. */
  media?: InboundMedia | null
  encryptionKey?: Buffer
}

export interface RecordedMessage {
  id: string
  /** Set when `message.received` was already queued for this message. */
  announcedAt: Date | null
  fromHistory: boolean
}

/**
 * Writes the materialized message, respecting the organization's retention.
 *
 * The upsert is there because the same event arrives more than once in
 * practice: a reconnect redelivers, and a message we sent also comes back
 * through the number's own `messages.upsert`. What counts as "the same" is the
 * whole key, not the id: an inbound message is chat + sender + id, because the
 * id is chosen by whoever sent it. Keyed on the id alone, a contact who knew
 * the id of someone else's pending message could merge their own media into
 * that row and have it announced under the other person's `fromPhone`.
 */
export async function recordMessage(
  db: Database,
  retention: RetentionResolver,
  input: RecordMessageInput,
): Promise<RecordedMessage | null> {
  const days = await retention.retentionDays(input.orgId)
  const decision = applyRetention(input.body, days, input.occurredAt)

  /*
   * The media descriptor follows the same retention as the body: with
   * retention 0 nothing that could fetch the content is ever written, and once
   * the body expires the file stops being downloadable too.
   */
  const keepsContent = days !== 0
  const media = input.media ?? null
  const mediaRef =
    media && keepsContent && input.encryptionKey
      ? encrypt(media.descriptor, input.encryptionKey)
      : null

  const inbound = input.direction === 'inbound'
  // The sender of a direct message is the chat itself; ours carry no sender.
  const fromJid = inbound ? (input.fromJid ?? input.chatId) : null

  const [row] = await db
    .insert(schema.messages)
    .values({
      orgId: input.orgId,
      sessionId: input.sessionId,
      chatId: input.chatId,
      engineMessageId: input.engineMessageId,
      direction: input.direction,
      type: input.type,
      status: input.status,
      fromJid,
      toJid: input.toJid ?? null,
      chatIdAlt: input.chatIdAlt ?? null,
      fromJidAlt: input.fromJidAlt ?? null,
      fromPhone: input.fromPhone ?? null,
      pushName: input.pushName ?? null,
      quotedEngineMessageId: input.quotedEngineMessageId ?? null,
      body: decision.body,
      mediaRef,
      mediaMimeType: media?.mimeType ?? null,
      mediaSize: media?.size ?? null,
      mediaFileName: media?.fileName ?? null,
      mediaSha256: media?.sha256 ?? null,
      contentExpiresAt: decision.contentExpiresAt,
      fromHistory: input.fromHistory ?? false,
      outboxId: input.outboxId ?? null,
      occurredAt: input.occurredAt,
    })
    .onConflictDoUpdate({
      target: inbound
        ? [
            schema.messages.orgId,
            schema.messages.sessionId,
            schema.messages.chatId,
            schema.messages.fromJid,
            schema.messages.engineMessageId,
          ]
        : [schema.messages.orgId, schema.messages.sessionId, schema.messages.engineMessageId],
      // A literal, not a parameter: Postgres matches the partial index by it.
      targetWhere: inbound ? sql`direction = 'inbound'` : sql`direction = 'outbound'`,
      /*
       * The same message arrives again on reconnects and through history sync.
       * What the first copy lacked is filled in, nothing it had is overwritten:
       * a live arrival also clears the history flag, so a message first seen in
       * history and then live still gets announced.
       */
      set: {
        updatedAt: new Date(),
        fromPhone: sql`coalesce(${schema.messages.fromPhone}, excluded.from_phone)`,
        pushName: sql`coalesce(${schema.messages.pushName}, excluded.push_name)`,
        chatIdAlt: sql`coalesce(${schema.messages.chatIdAlt}, excluded.chat_id_alt)`,
        fromJidAlt: sql`coalesce(${schema.messages.fromJidAlt}, excluded.from_jid_alt)`,
        mediaRef: sql`coalesce(${schema.messages.mediaRef}, excluded.media_ref)`,
        fromHistory: sql`${schema.messages.fromHistory} AND excluded.from_history`,
      },
    })
    .returning({
      id: schema.messages.id,
      announcedAt: schema.messages.announcedAt,
      fromHistory: schema.messages.fromHistory,
    })

  return row ?? null
}

/** Marks that `message.received` was queued, so redelivery can tell what never went out. */
export async function markAnnounced(
  db: Database,
  messageId: string,
  at = new Date(),
): Promise<void> {
  await db.update(schema.messages).set({ announcedAt: at }).where(eq(schema.messages.id, messageId))
}

/**
 * Advances the ACK trail.
 *
 * Two precautions here, both of them from how the protocol actually behaves:
 * ACKs arrive out of order, so the status only moves forward and never back;
 * and the same ACK arrives twice, so the trail uses `onConflictDoNothing` not
 * to duplicate the row that feeds the per-step latencies.
 */
export async function recordStatus(
  db: Database,
  input: {
    orgId: string
    sessionId: string
    /**
     * The chat the receipt came from. Required for engines whose ids are
     * chosen by the sending client (Baileys); the Cloud API's `wamid` is minted
     * by Meta and arrives signed, and its status carries only a bare number.
     */
    chatId: string | null
    engineMessageId: string
    status: MessageStatus
    occurredAt: Date
  },
): Promise<boolean> {
  const [message] = await db
    .select({ id: schema.messages.id, status: schema.messages.status })
    .from(schema.messages)
    .where(
      and(
        eq(schema.messages.orgId, input.orgId),
        eq(schema.messages.sessionId, input.sessionId),
        eq(schema.messages.engineMessageId, input.engineMessageId),
        /*
         * The chat too: an id alone is something any contact can repeat, and a
         * receipt from one chat must not move the trail of a message in
         * another. Either addressing form of the chat counts.
         */
        input.chatId === null
          ? undefined
          : or(
              eq(schema.messages.chatId, input.chatId),
              eq(schema.messages.chatIdAlt, input.chatId),
            ),
      ),
    )
    .limit(1)

  // ACK for a message we do not know: common right after connecting.
  if (!message) return false
  if (!isStatusAdvance(message.status, input.status)) return false

  await db.transaction(async (tx) => {
    await tx
      .update(schema.messages)
      .set({ status: input.status, updatedAt: new Date() })
      .where(eq(schema.messages.id, message.id))

    await tx
      .insert(schema.messageStatusEvents)
      .values({
        orgId: input.orgId,
        messageId: message.id,
        status: input.status,
        occurredAt: input.occurredAt,
      })
      .onConflictDoNothing({
        target: [schema.messageStatusEvents.messageId, schema.messageStatusEvents.status],
      })
  })

  return true
}

/**
 * Erases content that has already expired, keeping the metadata.
 *
 * The row goes on existing — that is what keeps volume, latency and the
 * delivery funnel intact after the message body has been dropped.
 */
export async function purgeExpiredContent(db: Database, limit = 1000): Promise<number> {
  const result = await db.execute(sql`
    UPDATE messages
    SET body = NULL,
        media_ref = NULL,
        media_file_name = NULL,
        content_expires_at = NULL,
        updated_at = now()
    WHERE id IN (
      SELECT id FROM messages
      WHERE content_expires_at IS NOT NULL
        AND content_expires_at <= now()
      LIMIT ${limit}
    )
    RETURNING id
  `)

  return [...result].length
}
