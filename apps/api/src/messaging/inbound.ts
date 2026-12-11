import { and, asc, type Database, eq, gte, isNull, lte, type SQL, schema } from '@awah/db'

/**
 * Path where the media of an inbound message is downloaded.
 *
 * It names the stored row, not the WhatsApp id: the id is chosen by the
 * sender, so two contacts can produce the same one, and a path built from it
 * could hand one person's file out as another's.
 */
export function mediaPath(sessionId: string, rowId: string): string {
  return `/v1/sessions/${sessionId}/messages/${rowId}/media`
}

/** The columns `message.received` is built from. */
export interface InboundRow {
  id: string
  sessionId: string
  engineMessageId: string
  chatId: string
  chatIdAlt: string | null
  fromJid: string | null
  fromJidAlt: string | null
  fromPhone: string | null
  pushName: string | null
  type: string
  body: string | null
  quotedEngineMessageId: string | null
  mediaRef: string | null
  mediaMimeType: string | null
  mediaSize: number | null
  mediaFileName: string | null
  mediaSha256: string | null
  fromHistory: boolean
  occurredAt: Date
}

export const inboundColumns = {
  id: schema.messages.id,
  sessionId: schema.messages.sessionId,
  engineMessageId: schema.messages.engineMessageId,
  chatId: schema.messages.chatId,
  chatIdAlt: schema.messages.chatIdAlt,
  fromJid: schema.messages.fromJid,
  fromJidAlt: schema.messages.fromJidAlt,
  fromPhone: schema.messages.fromPhone,
  pushName: schema.messages.pushName,
  type: schema.messages.type,
  body: schema.messages.body,
  quotedEngineMessageId: schema.messages.quotedEngineMessageId,
  mediaRef: schema.messages.mediaRef,
  mediaMimeType: schema.messages.mediaMimeType,
  mediaSize: schema.messages.mediaSize,
  mediaFileName: schema.messages.mediaFileName,
  mediaSha256: schema.messages.mediaSha256,
  fromHistory: schema.messages.fromHistory,
  occurredAt: schema.messages.occurredAt,
}

/**
 * The `message.received` payload. One builder for the live event and for
 * redelivery, so a redelivered message is indistinguishable from the original
 * except for the `redelivered` flag.
 *
 * `media` is present only while the file can still be fetched: once retention
 * wipes the descriptor, announcing a download that would 410 helps nobody.
 */
export function messageReceivedPayload(
  row: InboundRow,
  options: { redelivered?: boolean } = {},
): Record<string, unknown> {
  const hasMedia = row.mediaRef !== null
  return {
    sessionId: row.sessionId,
    messageId: row.engineMessageId,
    chatId: row.chatId,
    chatIdAlt: row.chatIdAlt,
    from: row.fromJid,
    fromAlt: row.fromJidAlt,
    fromPhone: row.fromPhone,
    pushName: row.pushName,
    type: row.type,
    body: row.body,
    quotedMessageId: row.quotedEngineMessageId,
    hasMedia,
    media: hasMedia
      ? {
          mimeType: row.mediaMimeType,
          fileName: row.mediaFileName,
          size: row.mediaSize,
          sha256: row.mediaSha256,
          path: mediaPath(row.sessionId, row.id),
        }
      : null,
    history: row.fromHistory,
    redelivered: options.redelivered === true,
    timestamp: row.occurredAt.toISOString(),
  }
}

export interface RedeliveryQuery {
  orgId: string
  sessionId: string
  since: Date
  until?: Date
  chatId?: string
  fromPhone?: string
  /** Only messages `message.received` never went out for. Default true. */
  onlyUnannounced?: boolean
  limit: number
}

/**
 * Inbound messages in a window, oldest first, for redelivery.
 *
 * This is the recovery path after an outage: the session reconnects (or is
 * paired again), history sync brings back what arrived meanwhile, and this
 * picks out what the integrator never heard about.
 */
export async function findForRedelivery(
  db: Database,
  query: RedeliveryQuery,
): Promise<InboundRow[]> {
  const conditions: SQL[] = [
    eq(schema.messages.orgId, query.orgId),
    eq(schema.messages.sessionId, query.sessionId),
    eq(schema.messages.direction, 'inbound'),
    gte(schema.messages.occurredAt, query.since),
  ]
  if (query.until) conditions.push(lte(schema.messages.occurredAt, query.until))
  if (query.chatId) conditions.push(eq(schema.messages.chatId, query.chatId))
  if (query.fromPhone) conditions.push(eq(schema.messages.fromPhone, query.fromPhone))
  if (query.onlyUnannounced !== false) conditions.push(isNull(schema.messages.announcedAt))

  return db
    .select(inboundColumns)
    .from(schema.messages)
    .where(and(...conditions))
    .orderBy(asc(schema.messages.occurredAt))
    .limit(query.limit)
}
