import { and, type Database, eq, type MessageType, schema, sql } from '@awah/db'
import { z } from 'zod'
import type { MessageKeyRef, OutboundContent, OutboundMedia, QuotedRef } from '../engines/types'
import { badRequest, notFound } from '../lib/errors'
import { safeFetch } from '../lib/net-guard'

/**
 * Media in a send request: a URL the gateway fetches, or the bytes in base64.
 * Exactly one of the two.
 */
export const mediaInputSchema = z
  .object({
    url: z.string().url().optional().describe('http(s) URL the gateway downloads at send time.'),
    base64: z.string().min(4).optional().describe('The file itself, base64 (no data: prefix).'),
    mimeType: z
      .string()
      .min(3)
      .max(255)
      .optional()
      .describe('Required with base64; taken from the response when downloading a URL.'),
    fileName: z.string().min(1).max(255).optional(),
  })
  .refine((m) => Boolean(m.url) !== Boolean(m.base64), {
    message: 'Give either url or base64, not both.',
  })

export type MediaInput = z.infer<typeof mediaInputSchema>

const replyTo = z
  .string()
  .min(1)
  .max(200)
  .optional()
  .describe('Id of a message in this chat (`messageId` of a webhook) to reply to.')

const target = z.string().min(1).max(200).describe('Id of the message the action applies to.')

/**
 * Everything `POST /v1/sessions/:id/messages` accepts besides plain `text`.
 * The discriminator is `type`, as in the webhooks.
 */
export const contentInputSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('text'),
    text: z.string().min(1).max(65536),
    replyTo,
    linkPreview: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('image'),
    media: mediaInputSchema,
    caption: z.string().max(4096).optional(),
    replyTo,
  }),
  z.object({
    type: z.literal('video'),
    media: mediaInputSchema,
    caption: z.string().max(4096).optional(),
    replyTo,
  }),
  z.object({
    type: z.literal('audio'),
    media: mediaInputSchema,
    voice: z.boolean().optional().describe('Send as a voice note (push-to-talk).'),
    replyTo,
  }),
  z.object({
    type: z.literal('document'),
    media: mediaInputSchema,
    caption: z.string().max(4096).optional(),
    replyTo,
  }),
  z.object({ type: z.literal('sticker'), media: mediaInputSchema, replyTo }),
  z.object({
    type: z.literal('location'),
    latitude: z.number().min(-90).max(90),
    longitude: z.number().min(-180).max(180),
    name: z.string().max(1000).optional(),
    address: z.string().max(1000).optional(),
    replyTo,
  }),
  z.object({
    type: z.literal('contact'),
    displayName: z.string().min(1).max(255),
    vcard: z.string().min(10).max(10_000).describe('vCard 3.0 text.'),
    replyTo,
  }),
  z.object({
    type: z.literal('reaction'),
    messageId: target,
    emoji: z.string().max(16).describe('Empty removes the reaction.'),
  }),
  z.object({ type: z.literal('edit'), messageId: target, text: z.string().min(1).max(65536) }),
  z.object({ type: z.literal('delete'), messageId: target }),
])

export type ContentInput = z.infer<typeof contentInputSchema>

/** Stored form of a target or quote: resolved once, at enqueue time. */
type StoredRef = MessageKeyRef & { body?: string | null }

/**
 * What goes into `outbox_messages.payload`. Media stays as given (URL or
 * base64): fetching happens at send time, so a URL that answers slowly holds
 * the scheduler's slot, not the HTTP request of whoever queued it.
 */
export type StoredContent =
  | { kind: 'text'; text: string; quoted?: StoredRef; linkPreview?: boolean }
  | {
      kind: 'image' | 'video' | 'document' | 'sticker' | 'audio'
      media: MediaInput
      caption?: string
      voice?: boolean
      quoted?: StoredRef
    }
  | {
      kind: 'location'
      latitude: number
      longitude: number
      name?: string
      address?: string
      quoted?: StoredRef
    }
  | { kind: 'contact'; displayName: string; vcard: string; quoted?: StoredRef }
  | { kind: 'reaction'; target: StoredRef; emoji: string }
  | { kind: 'edit'; target: StoredRef; text: string }
  | { kind: 'delete'; target: StoredRef }

/** The `type` column of the outbox and of `messages`. */
export function messageTypeOf(content: StoredContent): MessageType {
  switch (content.kind) {
    case 'edit':
      return 'text'
    case 'delete':
      return 'system'
    default:
      return content.kind
  }
}

/** The text the risk engine times typing against. */
export function textLengthOf(content: StoredContent): number {
  if ('text' in content && typeof content.text === 'string') return content.text.length
  if ('caption' in content && typeof content.caption === 'string') return content.caption.length
  return 0
}

/** The text kept in history for an outbound message, if any. */
export function bodyOf(content: StoredContent): string | null {
  if (content.kind === 'text' || content.kind === 'edit') return content.text
  if ('caption' in content && content.caption) return content.caption
  if (content.kind === 'location') return content.name ?? null
  if (content.kind === 'contact') return content.displayName
  if (content.kind === 'reaction') return content.emoji
  return null
}

/**
 * Looks up a message of this session and chat, to reply to, react to, edit or
 * delete. Targets must exist here: a key built from guesses (wrong `fromMe`,
 * missing participant) is silently ignored by WhatsApp, and a send that
 * "succeeds" while doing nothing is worse than a 404.
 */
async function resolveRef(
  db: Database,
  scope: { orgId: string; sessionId: string; chatId: string },
  engineMessageId: string,
): Promise<StoredRef> {
  const [row] = await db
    .select({
      chatId: schema.messages.chatId,
      direction: schema.messages.direction,
      fromJid: schema.messages.fromJid,
    })
    .from(schema.messages)
    .where(
      and(
        eq(schema.messages.orgId, scope.orgId),
        eq(schema.messages.sessionId, scope.sessionId),
        eq(schema.messages.engineMessageId, engineMessageId),
      ),
    )
    // The id is not unique on its own: prefer the copy in this chat.
    .orderBy(sql`${schema.messages.chatId} = ${scope.chatId} DESC`)
    .limit(1)

  if (!row) throw notFound(`Message ${engineMessageId} not found in this session.`)
  if (row.chatId !== scope.chatId) {
    throw badRequest('The referenced message belongs to another chat.')
  }

  const isGroup = row.chatId.endsWith('@g.us')
  return {
    chatId: row.chatId,
    id: engineMessageId,
    fromMe: row.direction === 'outbound',
    ...(isGroup && row.direction === 'inbound' && row.fromJid ? { participant: row.fromJid } : {}),
    /*
     * No body: copying the quoted text into the outbox payload made a second
     * copy of message content that retention never reached. It is looked up
     * at send time (`withQuotedBody`), from the row retention governs.
     */
  }
}

/**
 * Fills the quoted text a reply needs to render, from `messages` at send time.
 * Empty when retention already erased it — the quote still points at the right
 * message, it just shows no preview.
 */
export async function withQuotedBody(
  db: Database,
  scope: { orgId: string; sessionId: string },
  content: StoredContent,
): Promise<StoredContent> {
  if (!('quoted' in content) || !content.quoted || content.quoted.body !== undefined) {
    return content
  }
  const [row] = await db
    .select({ body: schema.messages.body })
    .from(schema.messages)
    .where(
      and(
        eq(schema.messages.orgId, scope.orgId),
        eq(schema.messages.sessionId, scope.sessionId),
        eq(schema.messages.chatId, content.quoted.chatId),
        eq(schema.messages.engineMessageId, content.quoted.id),
      ),
    )
    .limit(1)
  return { ...content, quoted: { ...content.quoted, body: row?.body ?? null } }
}

/** Validated request content → what the outbox stores. */
export async function toStoredContent(
  db: Database,
  scope: { orgId: string; sessionId: string; chatId: string },
  input: ContentInput,
): Promise<StoredContent> {
  const quoted =
    'replyTo' in input && input.replyTo
      ? { quoted: await resolveRef(db, scope, input.replyTo) }
      : {}

  switch (input.type) {
    case 'text':
      return { kind: 'text', text: input.text, linkPreview: input.linkPreview, ...quoted }
    case 'image':
    case 'video':
    case 'document':
    case 'sticker':
      if (input.media.base64 && !input.media.mimeType) {
        throw badRequest('media.mimeType is required when sending base64.')
      }
      return {
        kind: input.type,
        media: input.media,
        ...('caption' in input && input.caption ? { caption: input.caption } : {}),
        ...quoted,
      }
    case 'audio':
      if (input.media.base64 && !input.media.mimeType) {
        throw badRequest('media.mimeType is required when sending base64.')
      }
      return { kind: 'audio', media: input.media, voice: input.voice, ...quoted }
    case 'location':
      return {
        kind: 'location',
        latitude: input.latitude,
        longitude: input.longitude,
        name: input.name,
        address: input.address,
        ...quoted,
      }
    case 'contact':
      return { kind: 'contact', displayName: input.displayName, vcard: input.vcard, ...quoted }
    case 'reaction':
      return {
        kind: 'reaction',
        emoji: input.emoji,
        target: await resolveRef(db, scope, input.messageId),
      }
    case 'edit': {
      const ref = await resolveRef(db, scope, input.messageId)
      if (!ref.fromMe) throw badRequest('Only messages sent by this number can be edited.')
      return { kind: 'edit', text: input.text, target: ref }
    }
    case 'delete': {
      const ref = await resolveRef(db, scope, input.messageId)
      if (!ref.fromMe)
        throw badRequest('Only messages sent by this number can be deleted for everyone.')
      return { kind: 'delete', target: ref }
    }
  }
}

/**
 * Reads the outbox payload, including rows written before media existed
 * (`{ text }`), which go on being delivered as plain text.
 */
export function readStoredContent(payload: Record<string, unknown>): StoredContent | null {
  const content = payload.content as StoredContent | undefined
  if (content && typeof content === 'object' && typeof content.kind === 'string') return content
  if (typeof payload.text === 'string' && payload.text) return { kind: 'text', text: payload.text }
  return null
}

export interface MediaFetchOptions {
  maxBytes: number
  fetchImpl?: typeof fetch
  timeoutMs?: number
  /** Injected in tests. */
  resolve?: (hostname: string) => Promise<string[]>
}

/**
 * The policy for `media.url`, from the environment.
 *
 * No private destination, ever — not even what `PRIVATE_TARGET_ALLOWLIST`
 * opens for webhooks and integrations. `media.url` is sent by any operator
 * key, fetched by the server and forwarded over WhatsApp: allowing an internal
 * host here would turn every key that can send into a read proxy into the
 * network. Files on an internal server go as base64.
 */
export function mediaFetchPolicy(env: { MEDIA_MAX_BYTES: number }): MediaFetchOptions {
  return { maxBytes: env.MEDIA_MAX_BYTES }
}

/** Reads a response body up to a ceiling, without trusting Content-Length. */
async function readCapped(response: Response, maxBytes: number): Promise<Buffer> {
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error(`The media is larger than the ${maxBytes}-byte limit.`)
  }
  if (!response.body) return Buffer.alloc(0)

  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    total += chunk.byteLength
    if (total > maxBytes) throw new Error(`The media is larger than the ${maxBytes}-byte limit.`)
    chunks.push(Buffer.from(chunk))
  }
  return Buffer.concat(chunks)
}

/**
 * Turns the media of a stored send into bytes.
 *
 * A URL is fetched by the server, so it goes through the same SSRF guard as
 * webhooks and integrations, with redirects refused: a public URL that answers
 * 302 to 169.254.169.254 would otherwise walk straight past the check.
 */
export async function resolveMedia(
  input: MediaInput,
  options: MediaFetchOptions,
): Promise<OutboundMedia> {
  if (input.base64) {
    const data = Buffer.from(input.base64, 'base64')
    if (data.length === 0) throw new Error('media.base64 decodes to an empty file.')
    if (data.length > options.maxBytes) {
      throw new Error(`The media is larger than the ${options.maxBytes}-byte limit.`)
    }
    return {
      data,
      mimeType: input.mimeType ?? 'application/octet-stream',
      fileName: input.fileName,
    }
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 30_000)
  try {
    const response = await safeFetch(
      input.url ?? '',
      { signal: controller.signal },
      {
        // Fixed, not configurable: public destinations only, no redirects.
        allowPrivate: false,
        allowlist: [],
        field: 'media.url',
        fetchImpl: options.fetchImpl,
        resolve: options.resolve,
        maxRedirects: 0,
        maxBytes: options.maxBytes,
      },
    )
    if (!response.ok) {
      // The body is dropped, not left holding the socket open.
      await response.body?.cancel().catch(() => undefined)
      throw new Error(`Downloading media.url answered HTTP ${response.status}.`)
    }
    const data = await readCapped(response, options.maxBytes)
    if (data.length === 0) throw new Error('media.url returned an empty file.')

    const mimeType =
      input.mimeType ??
      response.headers.get('content-type')?.split(';')[0]?.trim() ??
      'application/octet-stream'
    // The guard already parsed this address, so it is a valid URL here.
    const fileName = input.fileName ?? fileNameFrom(new URL(input.url ?? ''))
    return { data, mimeType, fileName }
  } finally {
    clearTimeout(timer)
  }
}

/** The last path segment, or nothing when it is empty or not valid percent-encoding. */
function fileNameFrom(url: URL): string | undefined {
  try {
    return decodeURIComponent(url.pathname.split('/').pop() ?? '') || undefined
  } catch {
    return undefined
  }
}

/** Stored send → what the engine receives, with media fetched. */
export async function toOutboundContent(
  content: StoredContent,
  media: MediaFetchOptions,
): Promise<OutboundContent> {
  const quoted = (ref?: StoredRef): QuotedRef | undefined => ref
  switch (content.kind) {
    case 'text':
      return {
        kind: 'text',
        text: content.text,
        linkPreview: content.linkPreview,
        quoted: quoted(content.quoted),
      }
    case 'image':
    case 'video':
    case 'document':
      return {
        kind: content.kind,
        media: await resolveMedia(content.media, media),
        caption: content.caption,
        quoted: quoted(content.quoted),
      }
    case 'sticker':
      return {
        kind: 'sticker',
        media: await resolveMedia(content.media, media),
        quoted: quoted(content.quoted),
      }
    case 'audio':
      return {
        kind: 'audio',
        media: await resolveMedia(content.media, media),
        voice: content.voice,
        quoted: quoted(content.quoted),
      }
    case 'location':
    case 'contact':
      return { ...content, quoted: quoted(content.quoted) }
    case 'reaction':
    case 'edit':
    case 'delete':
      return content
  }
}
