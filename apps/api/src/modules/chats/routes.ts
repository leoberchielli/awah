import { createHash } from 'node:crypto'
import { and, type DbExecutor, eq, isNotNull, isNull, schema } from '@awah/db'
import type { FastifyInstance } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'
import { type AuthContext, requireAuth } from '../../auth/plugin'
import { loadSession as loadScopedSession } from '../../auth/scope'
import {
  downloadBaileysMedia,
  isExpiredMediaError,
  MediaTooLargeError,
} from '../../engines/baileys/media'
import type { GroupSummary, MessageKeyRef, NumberCheck } from '../../engines/types'
import { decrypt, encrypt } from '../../lib/crypto'
import { AppError, badRequest, conflict, notFound } from '../../lib/errors'
import { findForRedelivery, messageReceivedPayload } from '../../messaging/inbound'
import { announceOnce, markAnnounced } from '../../messaging/persistence'
import { emitWebhook } from '../../webhooks/emit'
import { normalizeChatId } from '../messages/routes'

/**
 * `Content-Disposition` for a name that may not be ASCII.
 *
 * Node refuses a header value outside Latin-1, so a legitimate "Relatório –
 * março.pdf" made the response fail. RFC 6266: an ASCII `filename` for old
 * clients and the real name in `filename*`, percent-encoded as RFC 5987 asks.
 */
export function contentDisposition(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')
  const encoded = encodeURIComponent(name).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  )
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`
}

/** A file name safe for Content-Disposition: no path, no quotes, no control characters. */
export function safeFileName(name: string | null, fallback: string): string {
  const base = (name ?? '').split(/[\\/]/).pop() ?? ''
  // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
  const cleaned = base.replace(/[\u0000-\u001f\u007f"]/g, '').trim()
  return cleaned.slice(0, 200) || fallback
}

const payloadTooLarge = (message: string) => new AppError(413, 'payload_too_large', message)

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'video/mp4': 'mp4',
  'audio/ogg': 'ogg',
  'audio/mpeg': 'mp3',
  'application/pdf': 'pdf',
}

/**
 * Conversation-level routes: what a gateway needs around messages beyond
 * sending them — downloading received media, redelivering what an outage
 * swallowed, read receipts, number checks, groups.
 */
export async function chatRoutes(app: FastifyInstance) {
  const route = app.withTypeProvider<ZodTypeProvider>()
  const encryptionKey = Buffer.from(app.env.ENCRYPTION_KEY, 'base64')

  const loadSession = (auth: AuthContext, sessionId: string) =>
    loadScopedSession(app.db, auth, sessionId)

  route.get(
    '/v1/sessions/:id/messages/:messageId/media',
    {
      preHandler: app.requirePermission('message:read'),
      schema: {
        tags: ['messages'],
        summary: 'Download received media',
        description:
          "Streams the photo, video, audio, document or sticker of a received message, decrypted. Works on any replica; when WhatsApp has already dropped the file from its CDN, the session asks the sender's phone to upload it again. 404 once retention has erased the content.",
        params: z.object({ id: z.string().uuid(), messageId: z.string().min(1).max(200) }),
      },
    },
    async (request, reply) => {
      const auth = requireAuth(request)
      const session = await loadSession(auth, request.params.id)
      if (session.engine !== 'baileys') {
        throw badRequest(`Media download is not available for the ${session.engine} engine.`)
      }

      /*
       * `media.path` in the webhook names the stored row. A WhatsApp id still
       * works, but it is chosen by the sender and two contacts can share one:
       * when it matches more than one message, refusing is the only answer
       * that cannot hand out the wrong person's file.
       */
      const { messageId } = request.params
      const rows = await app.db
        .select({
          id: schema.messages.id,
          mediaRef: schema.messages.mediaRef,
          size: schema.messages.mediaSize,
          mimeType: schema.messages.mediaMimeType,
          fileName: schema.messages.mediaFileName,
        })
        .from(schema.messages)
        .where(
          and(
            eq(schema.messages.orgId, auth.orgId),
            eq(schema.messages.sessionId, session.id),
            eq(schema.messages.direction, 'inbound'),
            UUID.test(messageId)
              ? eq(schema.messages.id, messageId)
              : eq(schema.messages.engineMessageId, messageId),
          ),
        )
        .limit(2)
      if (rows.length > 1) {
        throw conflict(
          'More than one received message has this id. Use the media.path from the webhook.',
        )
      }
      const [row] = rows

      if (!row?.mediaRef) {
        throw notFound('No downloadable media for this message (none, or erased by retention).')
      }

      const maxBytes = app.env.MEDIA_DOWNLOAD_MAX_BYTES
      if (row.size !== null && row.size > maxBytes) {
        throw payloadTooLarge(
          `This file is ${row.size} bytes; the gateway serves up to ${maxBytes} (MEDIA_DOWNLOAD_MAX_BYTES).`,
        )
      }

      /*
       * A deadline, and the client leaving: either one stops the CDN transfer
       * instead of leaving it running detached.
       */
      const gone = new AbortController()
      reply.raw.on('close', () => {
        if (!reply.raw.writableFinished) gone.abort()
      })
      const limits = {
        maxBytes,
        signal: AbortSignal.any([
          gone.signal,
          AbortSignal.timeout(app.env.MEDIA_DOWNLOAD_TIMEOUT_MS),
        ]),
      }
      const download = async (from: string) => {
        try {
          return await downloadBaileysMedia(from, limits)
        } catch (error) {
          if (error instanceof MediaTooLargeError) throw payloadTooLarge(error.message)
          throw error
        }
      }

      let descriptor = decrypt(row.mediaRef, encryptionKey)
      let data: Buffer
      try {
        data = await download(descriptor)
      } catch (error) {
        if (!isExpiredMediaError(error)) throw error
        const refreshed = await app.sessions.engineOpAnywhere<{ descriptor: string }>(
          auth.orgId,
          session.id,
          { op: 'refreshMedia', descriptor },
        )
        descriptor = refreshed.descriptor
        /*
         * Only on a row that still has its media: retention may have erased it
         * while the phone was uploading again, and this write must not bring
         * the descriptor back.
         */
        await app.db
          .update(schema.messages)
          .set({ mediaRef: encrypt(descriptor, encryptionKey), updatedAt: new Date() })
          .where(
            and(
              eq(schema.messages.id, row.id),
              isNotNull(schema.messages.mediaRef),
              isNull(schema.messages.contentPurgedAt),
            ),
          )
        data = await download(descriptor)
      }

      const mimeType = row.mimeType ?? 'application/octet-stream'
      const extension = EXTENSIONS[mimeType.split(';')[0]?.trim() ?? ''] ?? 'bin'
      // The fallback is built from the id in the URL, so it is cleaned the same way.
      const fileName = safeFileName(
        row.fileName,
        safeFileName(`${messageId}.${extension}`, `media.${extension}`),
      )

      void reply
        .header('content-type', mimeType)
        .header('content-length', data.length)
        .header('content-disposition', contentDisposition(fileName))
        .header('cache-control', 'private, no-store')
        /*
         * Computed from the bytes served. The sender's declared hash is in the
         * webhook; repeating it here would invite integrators to trust it for
         * integrity or dedup.
         */
        .header('x-awah-media-sha256', createHash('sha256').update(data).digest('base64'))
      return reply.send(data)
    },
  )

  route.post(
    '/v1/sessions/:id/messages/redeliver',
    {
      preHandler: app.requirePermission('message:send'),
      schema: {
        tags: ['messages'],
        summary: 'Redeliver received messages',
        description:
          'Queues `message.received` again for inbound messages in a window — by default only those that were never announced, which after an outage are the ones history sync brought back. Each redelivery carries `redelivered: true`. Use `dryRun` to see what would go out.',
        params: z.object({ id: z.string().uuid() }),
        body: z.object({
          since: z.coerce.date(),
          until: z.coerce.date().optional(),
          chatId: z.string().optional(),
          fromPhone: z
            .string()
            .regex(/^\d{6,20}$/)
            .optional(),
          onlyUnannounced: z.boolean().default(true),
          dryRun: z.boolean().default(false),
          limit: z.number().int().min(1).max(1000).default(200),
        }),
        response: {
          200: z.object({
            count: z.number(),
            dryRun: z.boolean(),
            messages: z.array(
              z.object({
                messageId: z.string(),
                chatId: z.string(),
                fromPhone: z.string().nullable(),
                type: z.string(),
                hasMedia: z.boolean(),
                history: z.boolean(),
                timestamp: z.string(),
              }),
            ),
          }),
        },
      },
    },
    async (request) => {
      const auth = requireAuth(request)
      const session = await loadSession(auth, request.params.id)
      const body = request.body

      const rows = await findForRedelivery(app.db, {
        orgId: auth.orgId,
        sessionId: session.id,
        since: body.since,
        until: body.until,
        chatId: body.chatId ? normalizeChatId(body.chatId) : undefined,
        fromPhone: body.fromPhone,
        onlyUnannounced: body.onlyUnannounced,
        limit: body.limit,
      })

      let sent = rows
      if (!body.dryRun) {
        sent = []
        for (const row of rows) {
          const emit = (db: DbExecutor) =>
            emitWebhook(db, {
              orgId: auth.orgId,
              sessionId: session.id,
              event: 'message.received',
              data: messageReceivedPayload(row, { redelivered: true }),
            })
          if (body.onlyUnannounced) {
            // A live arrival may have announced it meanwhile: claim, do not assume.
            if (await announceOnce(app.db, row.id, emit)) sent.push(row)
          } else {
            await emit(app.db)
            await markAnnounced(app.db, row.id)
            sent.push(row)
          }
        }
      }

      // What actually went out: a row a live arrival announced meanwhile is not counted.
      return {
        count: sent.length,
        dryRun: body.dryRun,
        messages: sent.map((row) => ({
          messageId: row.engineMessageId,
          chatId: row.chatId,
          fromPhone: row.fromPhone,
          type: row.type,
          hasMedia: row.mediaRef !== null,
          history: row.fromHistory,
          timestamp: row.occurredAt.toISOString(),
        })),
      }
    },
  )

  route.post(
    '/v1/sessions/:id/chats/:chatId/read',
    {
      preHandler: app.requirePermission('message:send'),
      schema: {
        tags: ['messages'],
        summary: 'Mark messages as read',
        description:
          'Sends read receipts (blue ticks). Without `messageIds`, marks the last 50 received messages of the chat.',
        params: z.object({ id: z.string().uuid(), chatId: z.string().min(3) }),
        body: z
          .object({ messageIds: z.array(z.string().min(1).max(200)).max(200).optional() })
          .default({}),
        response: { 200: z.object({ marked: z.number() }) },
      },
    },
    async (request) => {
      const auth = requireAuth(request)
      const session = await loadSession(auth, request.params.id)
      const chatId = normalizeChatId(request.params.chatId)

      const conditions = [
        eq(schema.messages.orgId, auth.orgId),
        eq(schema.messages.sessionId, session.id),
        eq(schema.messages.chatId, chatId),
        eq(schema.messages.direction, 'inbound'),
      ]
      const rows = await app.db
        .select({ id: schema.messages.engineMessageId, fromJid: schema.messages.fromJid })
        .from(schema.messages)
        .where(and(...conditions))
        .orderBy(schema.messages.occurredAt)
        .limit(request.body.messageIds ? 1000 : 50)

      const wanted = request.body.messageIds ? new Set(request.body.messageIds) : null
      const isGroup = chatId.endsWith('@g.us')
      const keys: MessageKeyRef[] = rows
        .filter((row) => !wanted || wanted.has(row.id))
        .map((row) => ({
          chatId,
          id: row.id,
          fromMe: false,
          ...(isGroup && row.fromJid ? { participant: row.fromJid } : {}),
        }))

      if (keys.length > 0) {
        await app.sessions.engineOpAnywhere(auth.orgId, session.id, { op: 'markRead', keys })
      }
      return { marked: keys.length }
    },
  )

  route.get(
    '/v1/sessions/:id/contacts/check',
    {
      preHandler: app.requirePermission('message:read'),
      schema: {
        tags: ['contacts'],
        summary: 'Check numbers on WhatsApp',
        description:
          'Whether each number has WhatsApp, with its JID and, when known, its LID. Use it before a first send: messaging numbers that do not exist is a classic ban signal.',
        params: z.object({ id: z.string().uuid() }),
        querystring: z.object({
          phones: z
            .string()
            .min(6)
            .describe('Comma-separated numbers with country code, up to 50.'),
        }),
        response: {
          200: z.object({
            results: z.array(
              z.object({
                phone: z.string(),
                exists: z.boolean(),
                jid: z.string().nullable(),
                lid: z.string().nullable(),
              }),
            ),
          }),
        },
      },
    },
    async (request) => {
      const auth = requireAuth(request)
      const session = await loadSession(auth, request.params.id)
      const phones = request.query.phones
        .split(',')
        .map((p) => p.replace(/\D/g, ''))
        .filter((p) => p.length >= 8)
      if (phones.length === 0 || phones.length > 50) {
        throw badRequest('Give between 1 and 50 numbers with country code.')
      }
      const results = await app.sessions.engineOpAnywhere<NumberCheck[]>(auth.orgId, session.id, {
        op: 'checkNumbers',
        phones,
      })
      return { results }
    },
  )

  route.get(
    '/v1/sessions/:id/contacts/:jid/picture',
    {
      preHandler: app.requirePermission('message:read'),
      schema: {
        tags: ['contacts'],
        summary: 'Profile picture URL',
        description: 'Null when there is none or the privacy settings hide it. The URL expires.',
        params: z.object({ id: z.string().uuid(), jid: z.string().min(3) }),
        response: { 200: z.object({ url: z.string().nullable() }) },
      },
    },
    async (request) => {
      const auth = requireAuth(request)
      const session = await loadSession(auth, request.params.id)
      return app.sessions.engineOpAnywhere<{ url: string | null }>(auth.orgId, session.id, {
        op: 'profilePicture',
        jid: normalizeChatId(request.params.jid),
      })
    },
  )

  route.get(
    '/v1/sessions/:id/groups',
    {
      preHandler: app.requirePermission('message:read'),
      schema: {
        tags: ['contacts'],
        summary: 'Groups the number is in',
        params: z.object({ id: z.string().uuid() }),
        response: {
          200: z.object({
            groups: z.array(
              z.object({
                id: z.string(),
                subject: z.string(),
                size: z.number(),
                owner: z.string().nullable(),
                announce: z.boolean(),
              }),
            ),
          }),
        },
      },
    },
    async (request) => {
      const auth = requireAuth(request)
      const session = await loadSession(auth, request.params.id)
      const groups = await app.sessions.engineOpAnywhere<GroupSummary[]>(auth.orgId, session.id, {
        op: 'listGroups',
      })
      return { groups }
    },
  )
}
