import { randomUUID } from 'node:crypto'
import { eq, schema, sql } from '@awah/db'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app'
import { loadEnv } from '../../src/env'
import { purgeExpiredContent, recordMessage } from '../../src/messaging/persistence'
import { OutboxRepository } from '../../src/repos/outbox'
import { replayDeadDeliveries } from '../../src/webhooks/emit'
import { createSession, type SeededOrg, seedOrg } from './helpers'

const hasInfra = Boolean(process.env.DATABASE_URL && process.env.REDIS_URL)

const CHAT = '5511933333333@s.whatsapp.net'

/**
 * Retention is a promise about content, wherever it was copied: once the
 * deadline passes, nothing that reads or downloads it may come back.
 */
describe.skipIf(!hasInfra)('retention erases content and keeps it erased', () => {
  let app: FastifyInstance
  let org: SeededOrg
  let sessionId: string
  let key: Buffer

  async function setRetention(days: number) {
    await app.db
      .update(schema.orgs)
      .set({ retentionDays: days })
      .where(eq(schema.orgs.id, org.orgId))
    app.retention.invalidate(org.orgId)
  }

  const receiveImage = (id: string, extra: { fromHistory?: boolean; occurredAt?: Date } = {}) =>
    recordMessage(app.db, app.retention, {
      orgId: org.orgId,
      sessionId,
      chatId: CHAT,
      engineMessageId: id,
      direction: 'inbound',
      type: 'image',
      body: 'legenda',
      fromJid: CHAT,
      status: 'delivered',
      occurredAt: extra.occurredAt ?? new Date(),
      fromHistory: extra.fromHistory,
      encryptionKey: key,
      media: {
        mimeType: 'image/jpeg',
        fileName: 'recibo.jpg',
        size: 10,
        sha256: 'c2hh',
        descriptor: '{"secret":"media-key"}',
      },
    })

  async function message(id: string) {
    const [row] = await app.db
      .select({
        mediaRef: schema.messages.mediaRef,
        body: schema.messages.body,
        expiresAt: schema.messages.contentExpiresAt,
        purgedAt: schema.messages.contentPurgedAt,
      })
      .from(schema.messages)
      .where(eq(schema.messages.id, id))
    return row
  }

  async function expireNow(id: string) {
    await app.db
      .update(schema.messages)
      .set({ contentExpiresAt: new Date(Date.now() - 1000) })
      .where(eq(schema.messages.id, id))
  }

  beforeAll(async () => {
    app = await buildApp(loadEnv())
    await app.ready()
    key = Buffer.from(app.env.ENCRYPTION_KEY, 'base64')
    org = await seedOrg(app.db)
    sessionId = await createSession(app.db, org.orgId)
  })

  afterAll(async () => {
    await org?.cleanup()
    await app?.close()
  })

  it('a redelivered copy does not bring purged media back', async () => {
    await setRetention(1)
    const first = await receiveImage('PURGE1')
    await expireNow(first?.id as string)
    await purgeExpiredContent(app.db)

    // The same message again, as history sync would bring it.
    await receiveImage('PURGE1', { fromHistory: true })

    const row = await message(first?.id as string)
    expect(row?.mediaRef).toBeNull()
    expect(row?.body).toBeNull()
    expect(row?.purgedAt).not.toBeNull()

    const response = await app.inject({
      method: 'GET',
      url: `/v1/sessions/${sessionId}/messages/${first?.id}/media`,
      headers: { authorization: `Bearer ${org.token}` },
    })
    expect(response.statusCode).toBe(404)
  })

  it('media filled in later gets an expiry from the current policy', async () => {
    await setRetention(0)
    const bare = await receiveImage('LATE1')
    expect((await message(bare?.id as string))?.mediaRef).toBeNull()
    // Under retention 0 the file name is content too, and is not kept.
    const [named] = await app.db
      .select({ fileName: schema.messages.mediaFileName })
      .from(schema.messages)
      .where(eq(schema.messages.id, bare?.id as string))
    expect(named?.fileName).toBeNull()

    await setRetention(7)
    await receiveImage('LATE1')
    const row = await message(bare?.id as string)
    expect(row?.mediaRef).not.toBeNull()
    expect(row?.expiresAt).not.toBeNull()
  })

  it('a copy already past its deadline is stored without content', async () => {
    await setRetention(1)
    const old = await receiveImage('OLD1', {
      fromHistory: true,
      occurredAt: new Date(Date.now() - 3 * 86_400_000),
    })
    const row = await message(old?.id as string)
    expect(row).toMatchObject({ mediaRef: null, body: null })
    const [named] = await app.db
      .select({ fileName: schema.messages.mediaFileName })
      .from(schema.messages)
      .where(eq(schema.messages.id, old?.id as string))
    expect(named?.fileName).toBeNull()
    expect(row?.purgedAt).not.toBeNull()
  })

  it('finished outbox rows and webhook deliveries are redacted with the deadline', async () => {
    await setRetention(1)
    const repo = new OutboxRepository(app.db, org.orgId)
    const { row: sent } = await repo.enqueue({
      sessionId,
      chatId: CHAT,
      clientMessageId: randomUUID(),
      type: 'text',
      payload: { text: 'conteudo do cliente' },
      maxAttempts: 3,
    })
    const { row: dead } = await repo.enqueue({
      sessionId,
      chatId: CHAT,
      clientMessageId: randomUUID(),
      type: 'text',
      payload: { text: 'outro conteudo' },
      maxAttempts: 3,
    })
    const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000)
    await app.db
      .update(schema.outboxMessages)
      .set({ status: 'sent', createdAt: twoDaysAgo })
      .where(eq(schema.outboxMessages.id, sent.id))
    await app.db
      .update(schema.outboxMessages)
      .set({ status: 'dead', createdAt: twoDaysAgo })
      .where(eq(schema.outboxMessages.id, dead.id))

    const [hook] = await app.db
      .insert(schema.webhooks)
      .values({
        orgId: org.orgId,
        url: 'https://example.com/h',
        secret: 's'.repeat(32),
        events: ['*'],
      })
      .returning({ id: schema.webhooks.id })
    const [delivery] = await app.db
      .insert(schema.webhookDeliveries)
      .values({
        orgId: org.orgId,
        webhookId: hook?.id as string,
        eventType: 'message.received',
        payload: { body: 'texto recebido', fromPhone: '5511933333333' },
        status: 'dead',
        responseBody: 'eco: texto recebido',
        createdAt: twoDaysAgo,
      })
      .returning({ id: schema.webhookDeliveries.id })

    await purgeExpiredContent(app.db)

    const outbox = await app.db
      .select({ payload: schema.outboxMessages.payload })
      .from(schema.outboxMessages)
      .where(sql`${schema.outboxMessages.id} IN (${sent.id}::uuid, ${dead.id}::uuid)`)
    for (const row of outbox) expect(row.payload).toEqual({ redacted: true })

    const [stored] = await app.db
      .select({
        payload: schema.webhookDeliveries.payload,
        responseBody: schema.webhookDeliveries.responseBody,
      })
      .from(schema.webhookDeliveries)
      .where(eq(schema.webhookDeliveries.id, delivery?.id as string))
    expect(stored).toEqual({ payload: { redacted: true }, responseBody: null })

    // Nothing left to send: replay and retry refuse.
    expect(await replayDeadDeliveries(app.db, org.orgId, [delivery?.id as string])).toBe(0)
    expect(await repo.retry(dead.id)).toBe(false)
  })

  /** Waiting in the queue — or stuck mid-delivery — is not a way past the deadline. */
  it.each(['retrying', 'delivering'] as const)(
    'a %s delivery after the deadline is redacted and dropped',
    async (stuckStatus) => {
      await setRetention(1)
      const [hook] = await app.db
        .insert(schema.webhooks)
        .values({
          orgId: org.orgId,
          url: 'https://example.com/p',
          secret: 's'.repeat(32),
          events: ['*'],
        })
        .returning({ id: schema.webhooks.id })
      const [delivery] = await app.db
        .insert(schema.webhookDeliveries)
        .values({
          orgId: org.orgId,
          webhookId: hook?.id as string,
          eventType: 'message.received',
          payload: { body: 'ainda na fila' },
          status: stuckStatus,
          createdAt: new Date(Date.now() - 2 * 86_400_000),
        })
        .returning({ id: schema.webhookDeliveries.id })

      await purgeExpiredContent(app.db)

      const [row] = await app.db
        .select({
          payload: schema.webhookDeliveries.payload,
          status: schema.webhookDeliveries.status,
        })
        .from(schema.webhookDeliveries)
        .where(eq(schema.webhookDeliveries.id, delivery?.id as string))
      expect(row).toEqual({ payload: { redacted: true }, status: 'dead' })
    },
  )

  it('deleting a session redacts the webhook deliveries that carried its messages', async () => {
    const doomed = await createSession(app.db, org.orgId)
    const [hook] = await app.db
      .insert(schema.webhooks)
      .values({
        orgId: org.orgId,
        url: 'https://example.com/d',
        secret: 's'.repeat(32),
        events: ['*'],
      })
      .returning({ id: schema.webhooks.id })
    const [delivery] = await app.db
      .insert(schema.webhookDeliveries)
      .values({
        orgId: org.orgId,
        webhookId: hook?.id as string,
        eventType: 'message.received',
        payload: { sessionId: doomed, body: 'do cliente' },
      })
      .returning({ id: schema.webhookDeliveries.id })

    const response = await app.inject({
      method: 'DELETE',
      url: `/v1/sessions/${doomed}`,
      headers: { authorization: `Bearer ${org.token}` },
    })
    expect(response.statusCode).toBe(204)

    const [row] = await app.db
      .select({
        payload: schema.webhookDeliveries.payload,
        status: schema.webhookDeliveries.status,
      })
      .from(schema.webhookDeliveries)
      .where(eq(schema.webhookDeliveries.id, delivery?.id as string))
    expect(row).toEqual({ payload: { redacted: true }, status: 'dead' })
  })

  it('retention 0 redacts a finished row at once, and leaves a pending one alone', async () => {
    await setRetention(0)
    const repo = new OutboxRepository(app.db, org.orgId)
    const { row: sent } = await repo.enqueue({
      sessionId,
      chatId: CHAT,
      clientMessageId: randomUUID(),
      type: 'text',
      payload: { text: 'agora' },
      maxAttempts: 3,
    })
    const { row: queued } = await repo.enqueue({
      sessionId,
      chatId: CHAT,
      clientMessageId: randomUUID(),
      type: 'text',
      payload: { text: 'ainda na fila' },
      maxAttempts: 3,
    })
    await app.db
      .update(schema.outboxMessages)
      .set({ status: 'sent' })
      .where(eq(schema.outboxMessages.id, sent.id))

    await purgeExpiredContent(app.db)

    const rows = await app.db
      .select({ id: schema.outboxMessages.id, payload: schema.outboxMessages.payload })
      .from(schema.outboxMessages)
      .where(sql`${schema.outboxMessages.id} IN (${sent.id}::uuid, ${queued.id}::uuid)`)
    expect(rows.find((r) => r.id === sent.id)?.payload).toEqual({ redacted: true })
    expect(rows.find((r) => r.id === queued.id)?.payload).toEqual({ text: 'ainda na fila' })
  })
})
