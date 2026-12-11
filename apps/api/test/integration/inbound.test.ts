import { and, eq, schema } from '@awah/db'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app'
import { loadEnv } from '../../src/env'
import { decrypt } from '../../src/lib/crypto'
import { markAnnounced, recordMessage } from '../../src/messaging/persistence'
import { createSession, type SeededOrg, seedOrg } from './helpers'

const hasInfra = Boolean(process.env.DATABASE_URL)

describe.skipIf(!hasInfra)('inbound messages, redelivery and rich sends', () => {
  let app: FastifyInstance
  let org: SeededOrg
  let sessionId: string
  let key: Buffer
  const chat = '5511988887777@s.whatsapp.net'
  const auth = () => ({ authorization: `Bearer ${org.token}` })

  const receive = (id: string, extra: Partial<Parameters<typeof recordMessage>[2]> = {}) =>
    recordMessage(app.db, app.retention, {
      orgId: org.orgId,
      sessionId,
      chatId: chat,
      engineMessageId: id,
      direction: 'inbound',
      type: 'text',
      body: `msg ${id}`,
      fromJid: chat,
      fromPhone: '5511988887777',
      status: 'delivered',
      occurredAt: new Date(),
      encryptionKey: key,
      ...extra,
    })

  beforeAll(async () => {
    app = await buildApp(loadEnv())
    await app.ready()
    key = Buffer.from(app.env.ENCRYPTION_KEY, 'base64')
    org = await seedOrg(app.db)
    sessionId = await createSession(app.db, org.orgId)
    await app.db.insert(schema.webhooks).values({
      orgId: org.orgId,
      url: 'https://example.com/hook',
      secret: 'test-secret',
      events: ['message.received'],
    })
  })

  afterAll(async () => {
    await org?.cleanup()
    await app?.close()
  })

  it('stores the media descriptor encrypted, never in clear', async () => {
    const recorded = await receive('MEDIA1', {
      type: 'image',
      media: {
        mimeType: 'image/jpeg',
        fileName: null,
        size: 10,
        sha256: 'c2hh',
        descriptor: '{"type":"image","secret":"media-key"}',
      },
    })

    const [row] = await app.db
      .select({ mediaRef: schema.messages.mediaRef, mime: schema.messages.mediaMimeType })
      .from(schema.messages)
      .where(eq(schema.messages.id, recorded?.id as string))

    expect(row?.mime).toBe('image/jpeg')
    expect(row?.mediaRef).not.toContain('media-key')
    expect(decrypt(row?.mediaRef as string, key)).toContain('media-key')
  })

  /** A message first seen in history, then live, must still be announced once. */
  it('a live copy clears the history flag and fills what the first copy lacked', async () => {
    await receive('HIST1', { fromHistory: true, fromPhone: null })
    const live = await receive('HIST1', {
      fromHistory: false,
      fromPhone: '5511988887777',
      pushName: 'Ana',
    })

    expect(live?.fromHistory).toBe(false)
    const [row] = await app.db
      .select({ phone: schema.messages.fromPhone, name: schema.messages.pushName })
      .from(schema.messages)
      .where(eq(schema.messages.id, live?.id as string))
    expect(row).toEqual({ phone: '5511988887777', name: 'Ana' })
  })

  it('redelivers only what was never announced, flagged as redelivered', async () => {
    const announced = await receive('OLD1')
    await markAnnounced(app.db, announced?.id as string)
    await receive('GAP1', { fromHistory: true })
    const since = new Date(Date.now() - 60_000).toISOString()

    const dry = await app.inject({
      method: 'POST',
      url: `/v1/sessions/${sessionId}/messages/redeliver`,
      headers: auth(),
      payload: { since, dryRun: true },
    })
    expect(dry.statusCode).toBe(200)
    const ids = dry.json().messages.map((m: { messageId: string }) => m.messageId)
    expect(ids).toContain('GAP1')
    expect(ids).not.toContain('OLD1')

    const before = await app.db
      .select({ id: schema.webhookDeliveries.id })
      .from(schema.webhookDeliveries)
      .where(eq(schema.webhookDeliveries.orgId, org.orgId))
    expect(before).toHaveLength(0)

    const real = await app.inject({
      method: 'POST',
      url: `/v1/sessions/${sessionId}/messages/redeliver`,
      headers: auth(),
      payload: { since },
    })
    expect(real.json().count).toBe(dry.json().count)

    const deliveries = await app.db
      .select({ payload: schema.webhookDeliveries.payload })
      .from(schema.webhookDeliveries)
      .where(eq(schema.webhookDeliveries.orgId, org.orgId))
    const gap = deliveries
      .map((d) => d.payload as Record<string, unknown>)
      .find((p) => p.messageId === 'GAP1')
    expect(gap).toMatchObject({ redelivered: true, history: true, fromPhone: '5511988887777' })

    const again = await app.inject({
      method: 'POST',
      url: `/v1/sessions/${sessionId}/messages/redeliver`,
      headers: auth(),
      payload: { since, dryRun: true },
    })
    expect(again.json().count).toBe(0)
  })

  /** Two redeliveries at once send the message once, and say so: the counts add up to one. */
  it('reports how many it really sent', async () => {
    await receive('RACE1', { fromHistory: true })
    const since = new Date(Date.now() - 60_000).toISOString()
    const call = () =>
      app.inject({
        method: 'POST',
        url: `/v1/sessions/${sessionId}/messages/redeliver`,
        headers: auth(),
        payload: { since, fromPhone: '5511988887777' },
      })
    const [a, b] = await Promise.all([call(), call()])
    const counted = [a, b].map((r) => r.json().count as number)
    const sentRace = [a, b].flatMap((r) =>
      r.json().messages.map((m: { messageId: string }) => m.messageId),
    )
    expect(sentRace.filter((id: string) => id === 'RACE1')).toHaveLength(1)
    expect(counted.reduce((x, y) => x + y, 0)).toBe(sentRace.length)
  })

  it('lists history by sender number, with media and history flags', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/v1/messages?sessionId=${sessionId}&fromPhone=5511988887777&direction=inbound`,
      headers: auth(),
    })
    expect(res.statusCode).toBe(200)
    const media = res
      .json()
      .messages.find((m: { engineMessageId: string }) => m.engineMessageId === 'MEDIA1')
    expect(media).toMatchObject({
      hasMedia: true,
      mediaMimeType: 'image/jpeg',
      fromPhone: '5511988887777',
    })
  })

  it('media download answers 404 when the message has none', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/v1/sessions/${sessionId}/messages/OLD1/media`,
      headers: auth(),
    })
    expect(res.statusCode).toBe(404)
  })

  /** The declared size is checked before anything is fetched from the CDN. */
  it('refuses a file larger than the download ceiling without fetching it', async () => {
    const big = await receive('HUGE1', {
      type: 'document',
      media: {
        mimeType: 'application/pdf',
        fileName: 'enorme.pdf',
        size: app.env.MEDIA_DOWNLOAD_MAX_BYTES + 1,
        sha256: 'c2hh',
        descriptor: '{"type":"document"}',
      },
    })
    const res = await app.inject({
      method: 'GET',
      url: `/v1/sessions/${sessionId}/messages/${big?.id}/media`,
      headers: auth(),
    })
    expect(res.statusCode).toBe(413)
    expect(res.json().error.message).toContain('MEDIA_DOWNLOAD_MAX_BYTES')
  })

  describe('rich sends', () => {
    const send = (payload: Record<string, unknown>) =>
      app.inject({
        method: 'POST',
        url: `/v1/sessions/${sessionId}/messages`,
        headers: auth(),
        payload: { chatId: chat, ...payload },
      })

    it('queues an image in base64 with its type', async () => {
      const res = await send({
        content: {
          type: 'image',
          caption: 'recibo',
          media: { base64: Buffer.from('fake').toString('base64'), mimeType: 'image/png' },
        },
      })
      expect(res.statusCode).toBe(202)

      const [row] = await app.db
        .select({ type: schema.outboxMessages.type, payload: schema.outboxMessages.payload })
        .from(schema.outboxMessages)
        .where(
          and(
            eq(schema.outboxMessages.orgId, org.orgId),
            eq(schema.outboxMessages.id, res.json().outboxId),
          ),
        )
      expect(row?.type).toBe('image')
      expect(row?.payload).toMatchObject({ content: { kind: 'image', caption: 'recibo' } })
    })

    it('a reply resolves the quoted message from history', async () => {
      const res = await send({ content: { type: 'text', text: 'recebido', replyTo: 'GAP1' } })
      expect(res.statusCode).toBe(202)
      const [row] = await app.db
        .select({ payload: schema.outboxMessages.payload })
        .from(schema.outboxMessages)
        .where(eq(schema.outboxMessages.id, res.json().outboxId))
      expect(row?.payload).toMatchObject({
        content: { quoted: { id: 'GAP1', fromMe: false, chatId: chat } },
      })
      // The quoted text is not copied into the queue, where retention never reached it.
      expect(JSON.stringify(row?.payload)).not.toContain('msg GAP1')
    })

    it('refuses targets that do not exist or cannot be edited', async () => {
      expect(
        (await send({ content: { type: 'reaction', messageId: 'NOPE', emoji: '👍' } })).statusCode,
      ).toBe(404)
      expect(
        (await send({ content: { type: 'edit', messageId: 'OLD1', text: 'x' } })).statusCode,
      ).toBe(400)
      expect((await send({ text: 'a', content: { type: 'text', text: 'b' } })).statusCode).toBe(400)
      expect((await send({})).statusCode).toBe(400)
    })

    it('still accepts the plain text shortcut', async () => {
      expect((await send({ text: 'oi' })).statusCode).toBe(202)
    })
  })

  it('live operations on a session that is not running answer 400, not 500', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/v1/sessions/${sessionId}/contacts/check?phones=5511988887777`,
      headers: auth(),
    })
    expect(res.statusCode).toBe(400)
  })
})
