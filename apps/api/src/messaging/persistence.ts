import {
  and,
  type Database,
  type DbExecutor,
  eq,
  inArray,
  isNull,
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
   * A copy that arrives already past its deadline — old history, a late
   * redelivery — is stored as metadata and a tombstone, never with content
   * the next purge would have to catch.
   */
  const born = new Date()
  const alreadyExpired =
    decision.contentExpiresAt !== null && decision.contentExpiresAt.getTime() <= born.getTime()

  /*
   * The media descriptor follows the same retention as the body: with
   * retention 0 nothing that could fetch the content is ever written, and once
   * the body expires the file stops being downloadable too.
   */
  const keepsContent = days !== 0 && !alreadyExpired
  const media = input.media ?? null
  const mediaRef =
    media && keepsContent && input.encryptionKey
      ? encrypt(media.descriptor, input.encryptionKey)
      : null

  const inbound = input.direction === 'inbound'
  // The sender of a direct message is the chat itself; ours carry no sender.
  const fromJid = inbound ? (input.fromJid ?? input.chatId) : null

  if (!inbound)
    return write(
      db,
      input,
      { chatId: input.chatId, fromJid: null },
      decision,
      mediaRef,
      alreadyExpired,
      born,
    )

  /*
   * The same message can come back addressed the other way — phone number
   * once, LID the next (a reconnect redelivery, the offline queue). Keyed on
   * the raw addresses that is two rows and two announcements, a receipt
   * processed twice. So a copy is matched to an existing row through the
   * addressing WhatsApp's server attests (the `*Alt` fields), never through
   * the LID map the client learns, and written under that row's key. The
   * advisory lock keeps two copies arriving together from both missing it.
   */
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${input.sessionId}:${input.engineMessageId}`}, 0))`,
    )
    const chats = [input.chatId, input.chatIdAlt].filter((v): v is string => Boolean(v))
    const senders = [fromJid, input.fromJidAlt].filter((v): v is string => Boolean(v))
    const [twin] = await tx
      .select({ chatId: schema.messages.chatId, fromJid: schema.messages.fromJid })
      .from(schema.messages)
      .where(
        and(
          eq(schema.messages.orgId, input.orgId),
          eq(schema.messages.sessionId, input.sessionId),
          eq(schema.messages.engineMessageId, input.engineMessageId),
          eq(schema.messages.direction, 'inbound'),
          or(inArray(schema.messages.chatId, chats), inArray(schema.messages.chatIdAlt, chats)),
          or(
            inArray(schema.messages.fromJid, senders),
            inArray(schema.messages.fromJidAlt, senders),
          ),
        ),
      )
      .limit(1)

    const key = twin
      ? { chatId: twin.chatId, fromJid: twin.fromJid }
      : { chatId: input.chatId, fromJid }
    const alternate = {
      chatIdAlt: twin && twin.chatId !== input.chatId ? input.chatId : (input.chatIdAlt ?? null),
      fromJidAlt: twin && twin.fromJid !== fromJid ? fromJid : (input.fromJidAlt ?? null),
    }
    return write(tx, { ...input, ...alternate }, key, decision, mediaRef, alreadyExpired, born)
  })
}

async function write(
  db: DbExecutor,
  input: RecordMessageInput,
  key: { chatId: string; fromJid: string | null },
  decision: ReturnType<typeof applyRetention>,
  mediaRef: string | null,
  alreadyExpired: boolean,
  born: Date,
): Promise<RecordedMessage | null> {
  const inbound = input.direction === 'inbound'
  const media = input.media ?? null
  const fromJid = key.fromJid

  const [row] = await db
    .insert(schema.messages)
    .values({
      orgId: input.orgId,
      sessionId: input.sessionId,
      chatId: key.chatId,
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
      body: alreadyExpired ? null : decision.body,
      mediaRef,
      mediaMimeType: media?.mimeType ?? null,
      mediaSize: media?.size ?? null,
      // A copy born past its deadline keeps no content, the file name included.
      /*
       * The file name is content too: kept only alongside a downloadable
       * descriptor, never under retention 0 or on a copy born expired.
       */
      mediaFileName: mediaRef ? (media?.fileName ?? null) : null,
      mediaSha256: media?.sha256 ?? null,
      contentExpiresAt: decision.contentExpiresAt,
      contentPurgedAt: alreadyExpired ? born : null,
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
        /*
         * Media is filled in only on a row retention has not erased, and when
         * it is, the expiry is computed again from the current policy — the
         * row may have been born under retention 0, with no expiry at all.
         */
        mediaRef: sql`CASE WHEN ${schema.messages.contentPurgedAt} IS NOT NULL THEN NULL
          ELSE coalesce(${schema.messages.mediaRef}, excluded.media_ref) END`,
        contentExpiresAt: sql`CASE
          WHEN ${schema.messages.contentPurgedAt} IS NULL
            AND ${schema.messages.mediaRef} IS NULL
            AND excluded.media_ref IS NOT NULL
          THEN excluded.content_expires_at
          ELSE ${schema.messages.contentExpiresAt} END`,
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

/**
 * Queues `message.received` for a message at most once, whoever else is trying.
 *
 * Checking `announcedAt` and writing it afterwards let two concurrent copies
 * of the same event (a Meta replay, a reconnect redelivery, a redeliver call
 * overlapping a live arrival) both see "not yet" and both announce. Here the
 * claim is a conditional UPDATE, and the webhook is queued in the same
 * transaction: only the copy that wins the claim emits, and if queueing fails
 * the claim rolls back with it.
 */
export async function announceOnce(
  db: Database,
  messageId: string,
  emit: (tx: DbExecutor) => Promise<unknown>,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const claimed = await tx
      .update(schema.messages)
      .set({ announcedAt: new Date() })
      .where(and(eq(schema.messages.id, messageId), isNull(schema.messages.announcedAt)))
      .returning({ id: schema.messages.id })
    if (claimed.length === 0) return false
    await emit(tx)
    return true
  })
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
    // A receipt is about what we sent: an inbound row reusing the id comes last.
    .orderBy(sql`${schema.messages.direction} = 'outbound' DESC`)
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
        content_purged_at = now(),
        updated_at = now()
    WHERE id IN (
      SELECT id FROM messages
      WHERE content_expires_at IS NOT NULL
        AND content_expires_at <= now()
        AND content_purged_at IS NULL
      LIMIT ${limit}
    )
    RETURNING id
  `)

  const copies = await purgeDerivedCopies(db, limit)
  return [...result].length + copies
}

/** What a redacted queue payload is replaced with. */
export const REDACTED = { redacted: true } as const

/**
 * Retention for the copies of content outside `messages`.
 *
 * The outbox keeps what was sent (text, caption, media, contact card) and each
 * webhook delivery keeps the event it carried (the body of a received message,
 * among others), plus up to 1000 characters of the receiver's answer. Erasing
 * only `messages` left all of that in place forever. Here a queue row is
 * redacted once it is finished (sent, delivered or dead) and the organization's
 * deadline has passed since it was created — at once, under retention 0. What
 * stays is the metadata that feeds the counters. A redacted row can no longer
 * be replayed: there is nothing left to send.
 */
async function purgeDerivedCopies(db: Database, limit: number): Promise<number> {
  const outbox = await db.execute(sql`
    UPDATE outbox_messages m
    SET payload = ${JSON.stringify(REDACTED)}::jsonb, updated_at = now()
    WHERE m.id IN (
      SELECT q.id FROM outbox_messages q
      JOIN orgs o ON o.id = q.org_id
      WHERE q.status IN ('sent', 'dead')
        AND o.retention_days >= 0
        AND q.created_at <= now() - make_interval(days => o.retention_days)
        AND NOT (q.payload ? 'redacted')
      LIMIT ${limit}
    )
    RETURNING m.id
  `)

  const deliveries = await db.execute(sql`
    UPDATE webhook_deliveries d
    SET payload = ${JSON.stringify(REDACTED)}::jsonb, response_body = NULL
    WHERE d.id IN (
      SELECT w.id FROM webhook_deliveries w
      JOIN orgs o ON o.id = w.org_id
      WHERE w.status IN ('delivered', 'dead')
        AND o.retention_days >= 0
        AND w.created_at <= now() - make_interval(days => o.retention_days)
        AND NOT (w.payload ? 'redacted')
      LIMIT ${limit}
    )
    RETURNING d.id
  `)

  /*
   * A delivery still waiting when the deadline passes carries content past
   * retention too. It is not sent late with what should already be gone: it
   * goes to the dead queue, redacted, with the reason. Retention 0 is left
   * out here — its deadline is "at once", and a delivery has to exist long
   * enough to be made.
   */
  const expired = await db.execute(sql`
    UPDATE webhook_deliveries d
    SET payload = ${JSON.stringify(REDACTED)}::jsonb,
        response_body = NULL,
        status = 'dead',
        last_error = 'Content expired under the organization retention before delivery.'
    WHERE d.id IN (
      SELECT w.id FROM webhook_deliveries w
      JOIN orgs o ON o.id = w.org_id
      -- 'delivering' too: a row stuck mid-delivery must not outlive the deadline either.
      WHERE w.status IN ('pending', 'retrying', 'delivering')
        AND o.retention_days > 0
        AND w.created_at <= now() - make_interval(days => o.retention_days)
      LIMIT ${limit}
    )
    RETURNING d.id
  `)

  return [...outbox].length + [...deliveries].length + [...expired].length
}

/**
 * A deleted session takes its messages with it (cascade), but the webhook
 * deliveries that carried them have no session column: they are redacted by
 * the session id in their payload, and what had not gone out yet is dropped
 * to the dead queue.
 */
export async function redactSessionDeliveries(
  db: DbExecutor,
  orgId: string,
  sessionId: string,
): Promise<number> {
  const result = await db.execute(sql`
    UPDATE webhook_deliveries
    SET payload = ${JSON.stringify(REDACTED)}::jsonb,
        response_body = NULL,
        status = CASE WHEN status IN ('pending', 'retrying')
                      THEN 'dead'::webhook_delivery_status ELSE status END,
        last_error = CASE WHEN status IN ('pending', 'retrying')
                          THEN 'The session was deleted before delivery.' ELSE last_error END
    WHERE org_id = ${orgId}::uuid
      AND payload->>'sessionId' = ${sessionId}
      AND NOT (payload ? 'redacted')
    RETURNING id
  `)
  return [...result].length
}
