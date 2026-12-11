import { sql } from 'drizzle-orm'
import {
  bigserial,
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'
import { messageDirection, messageStatus, messageType, outboxStatus } from './enums'
import { sessions } from './sessions'
import { orgs } from './tenancy'

/**
 * Durable send queue (§4.2). Every send call becomes a row here BEFORE any
 * network I/O — if the process dies halfway, the message goes out later.
 *
 * `availableAt` is the scheduler's single clock: retry backoff and the risk
 * engine's hold write to the same field, so there is only one eligibility test.
 */
export const outboxMessages = pgTable(
  'outbox_messages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: uuid('org_id')
      .notNull()
      .references(() => orgs.id, { onDelete: 'cascade' }),
    sessionId: uuid('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),

    /**
     * Total arrival order. Per-chat FIFO needs an absolute tie-breaker: two
     * sends created in the same microsecond would carry the same `created_at`,
     * and the chat's queue would lose its order under exactly the load where
     * order matters most.
     */
    seq: bigserial('seq', { mode: 'number' }).notNull(),

    /** Idempotency: the same id from the client never produces two sends on a session. */
    clientMessageId: text('client_message_id').notNull(),
    chatId: text('chat_id').notNull(),
    type: messageType('type').notNull(),
    payload: jsonb('payload').notNull(),

    status: outboxStatus('status').notNull().default('queued'),
    attempts: integer('attempts').notNull().default(0),
    maxAttempts: integer('max_attempts').notNull().default(5),
    availableAt: timestamp('available_at', { withTimezone: true }).notNull().defaultNow(),
    /** Why the risk engine held this message, when it did. */
    heldReason: text('held_reason'),
    lastError: text('last_error'),

    /**
     * Token of the current claim. Every finish (sent, failed, held, released)
     * must present it, so a worker whose claim was recovered from under it
     * cannot overwrite the outcome of the attempt that replaced it.
     */
    claimId: uuid('claim_id'),

    /** Id the engine assigned after the send, used in reconciliation. */
    engineMessageId: text('engine_message_id'),

    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    sentAt: timestamp('sent_at', { withTimezone: true }),
  },
  (t) => [
    /*
     * Idempotency per session. Org-wide, a send on one session resolved to,
     * or silently suppressed, another session's row with the same key — and
     * handed it to a key whose scope did not even reach that session.
     */
    unique('outbox_client_message_key').on(t.orgId, t.sessionId, t.clientMessageId),
    // Scheduler sweep: picks up what is eligible now, in arrival order.
    index('outbox_dispatch_idx').on(t.status, t.availableAt, t.seq),
    // FIFO order within a chat, with parallelism across distinct chats.
    index('outbox_chat_order_idx').on(t.sessionId, t.chatId, t.seq),
  ],
)

/**
 * Materialized message, in both directions.
 *
 * `body` and the media references are wiped once `contentExpiresAt` passes,
 * degrading the row to pure metadata — that is how the retention TTL from §2
 * works without losing the volume and latency KPIs.
 */
export const messages = pgTable(
  'messages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: uuid('org_id')
      .notNull()
      .references(() => orgs.id, { onDelete: 'cascade' }),
    sessionId: uuid('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),

    chatId: text('chat_id').notNull(),
    engineMessageId: text('engine_message_id').notNull(),
    direction: messageDirection('direction').notNull(),
    type: messageType('type').notNull(),
    status: messageStatus('status').notNull().default('pending'),

    fromJid: text('from_jid'),
    toJid: text('to_jid'),
    /** The other addressing form of the chat and the sender (phone ↔ LID). */
    chatIdAlt: text('chat_id_alt'),
    fromJidAlt: text('from_jid_alt'),
    /**
     * The sender's number, digits only, resolved from a LID when WhatsApp hid
     * it. Integrators match people by phone; a LID matches nothing they have.
     */
    fromPhone: text('from_phone'),
    pushName: text('push_name'),
    quotedEngineMessageId: text('quoted_engine_message_id'),

    /** Null once the retention TTL expires. */
    body: text('body'),
    /**
     * For inbound media: what the engine needs to download the file again,
     * encrypted with ENCRYPTION_KEY because it carries the media key. Wiped with
     * the body when retention expires, which is also when the file stops being
     * downloadable.
     */
    mediaRef: text('media_ref'),
    mediaMimeType: text('media_mime_type'),
    mediaSize: integer('media_size'),
    mediaFileName: text('media_file_name'),
    mediaSha256: text('media_sha256'),
    contentExpiresAt: timestamp('content_expires_at', { withTimezone: true }),
    /**
     * When retention erased the content. A tombstone, kept apart from the
     * expiry: a null expiry means "keep forever", and the purge used to write
     * exactly that, so a redelivered copy could refill the media of a row that
     * had already been erased and it would then never expire.
     */
    contentPurgedAt: timestamp('content_purged_at', { withTimezone: true }),

    /**
     * Came from history sync rather than live. History is stored to be found
     * and redelivered, never announced on its own.
     */
    fromHistory: boolean('from_history').notNull().default(false),
    /** When `message.received` was queued for this message; null if never. */
    announcedAt: timestamp('announced_at', { withTimezone: true }),

    outboxId: uuid('outbox_id').references(() => outboxMessages.id, { onDelete: 'set null' }),

    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    /*
     * Identity of a message. The stanza id is chosen by the sending client, so
     * on its own it identifies nothing: WhatsApp's key is chat + sender + id.
     * Inbound rows are keyed on all three, so a contact who reuses someone
     * else's id gets a row of their own instead of merging into the victim's.
     * Outbound ids are minted by this number's devices, and the same send
     * comes back as an echo addressed either way (phone or LID), so they stay
     * keyed on the id alone.
     */
    uniqueIndex('messages_inbound_identity_key')
      .on(t.orgId, t.sessionId, t.chatId, t.fromJid, t.engineMessageId)
      .where(sql`${t.direction} = 'inbound'`),
    uniqueIndex('messages_outbound_identity_key')
      .on(t.orgId, t.sessionId, t.engineMessageId)
      .where(sql`${t.direction} = 'outbound'`),
    index('messages_engine_id_idx').on(t.sessionId, t.engineMessageId),
    index('messages_chat_idx').on(t.orgId, t.chatId, t.occurredAt),
    index('messages_session_time_idx').on(t.sessionId, t.occurredAt),
    // Redelivery and lookup by sender number.
    index('messages_from_phone_idx').on(t.orgId, t.fromPhone, t.occurredAt),
    // Used by the content purge job.
    index('messages_retention_idx').on(t.contentExpiresAt),
  ],
)

/**
 * Append-only ACK trail. It is the source of the sent → delivered → read funnel
 * and of the p50/p95/p99 latencies per stage (§7).
 */
export const messageStatusEvents = pgTable(
  'message_status_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: uuid('org_id')
      .notNull()
      .references(() => orgs.id, { onDelete: 'cascade' }),
    messageId: uuid('message_id')
      .notNull()
      .references(() => messages.id, { onDelete: 'cascade' }),
    status: messageStatus('status').notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('message_status_unique').on(t.messageId, t.status),
    index('message_status_message_idx').on(t.messageId, t.occurredAt),
  ],
)
