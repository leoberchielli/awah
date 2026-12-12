import { and, eq, schema } from '@awah/db'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app'
import type { InboundMessage } from '../../src/engines/types'
import { loadEnv } from '../../src/env'
import { recordMessage, recordStatus } from '../../src/messaging/persistence'
import type { MessageEventHandler } from '../../src/sessions/manager'
import { createSession, type SeededOrg, seedOrg } from './helpers'

const hasInfra = Boolean(process.env.DATABASE_URL && process.env.REDIS_URL)

const VICTIM = '5511911111111@s.whatsapp.net'
const ATTACKER = '5511922222222@s.whatsapp.net'

/**
 * WhatsApp identifies a message by chat + sender + id, and the id is chosen by
 * the sending client. These cases are the ways a contact who learns someone
 * else's id used to merge into that person's row.
 */
describe.skipIf(!hasInfra)('identity of a stored message', () => {
  let app: FastifyInstance
  let org: SeededOrg
  let sessionId: string

  /** The engine event as the session manager hands it to the workers. */
  async function deliver(event: Partial<InboundMessage>) {
    const handlers = (app.sessions as unknown as { messageHandlers: MessageEventHandler[] })
      .messageHandlers
    const full = {
      type: 'message.received',
      engineMessageId: 'X',
      chatId: VICTIM,
      chatIdAlt: null,
      fromJid: VICTIM,
      fromJidAlt: null,
      fromPhone: VICTIM.split('@')[0] ?? null,
      pushName: null,
      messageType: 'text',
      body: 'oi',
      quotedMessageId: null,
      media: null,
      fromMe: false,
      history: false,
      occurredAt: new Date(),
      ...event,
    } as Parameters<MessageEventHandler>[1]
    for (const handler of handlers) await handler({ orgId: org.orgId, sessionId }, full)
  }

  async function rows(engineMessageId: string) {
    return app.db
      .select({
        id: schema.messages.id,
        chatId: schema.messages.chatId,
        fromPhone: schema.messages.fromPhone,
        mediaRef: schema.messages.mediaRef,
        direction: schema.messages.direction,
        announcedAt: schema.messages.announcedAt,
        status: schema.messages.status,
      })
      .from(schema.messages)
      .where(
        and(
          eq(schema.messages.sessionId, sessionId),
          eq(schema.messages.engineMessageId, engineMessageId),
        ),
      )
  }

  async function announced() {
    const deliveries = await app.db
      .select({ payload: schema.webhookDeliveries.payload })
      .from(schema.webhookDeliveries)
      .where(eq(schema.webhookDeliveries.orgId, org.orgId))
    return deliveries.map((d) => d.payload as Record<string, unknown>)
  }

  beforeAll(async () => {
    app = await buildApp(loadEnv())
    await app.ready()
    org = await seedOrg(app.db)
    sessionId = await createSession(app.db, org.orgId)
    await app.db.insert(schema.webhooks).values({
      orgId: org.orgId,
      url: 'https://example.com/hook',
      secret: 's'.repeat(32),
      events: ['message.received'],
    })
  })

  afterAll(async () => {
    await org?.cleanup()
    await app?.close()
  })

  it("another contact reusing a pending message's id gets a row of their own", async () => {
    // The victim's message arrived in history: stored, not yet announced.
    await deliver({ engineMessageId: 'DUP1', history: true, body: 'recibo do Joao' })
    // The attacker sends a live image with the same id.
    await deliver({
      engineMessageId: 'DUP1',
      chatId: ATTACKER,
      fromJid: ATTACKER,
      fromPhone: '5511922222222',
      messageType: 'image',
      body: null,
      media: {
        mimeType: 'image/jpeg',
        fileName: null,
        size: 10,
        sha256: 'c2hh',
        descriptor: '{"forged":true}',
      },
    })

    const stored = await rows('DUP1')
    expect(stored).toHaveLength(2)
    const victim = stored.find((r) => r.chatId === VICTIM)
    expect(victim?.mediaRef).toBeNull()
    expect(victim?.announcedAt).toBeNull()

    const payloads = (await announced()).filter((p) => p.messageId === 'DUP1')
    expect(payloads).toHaveLength(1)
    expect(payloads[0]).toMatchObject({ fromPhone: '5511922222222', chatId: ATTACKER })
    // The media path names the attacker's own row, never the victim's id.
    const attacker = stored.find((r) => r.chatId === ATTACKER)
    expect((payloads[0]?.media as { path: string } | undefined)?.path).toBe(
      `/v1/sessions/${sessionId}/messages/${attacker?.id}/media`,
    )
  })

  it('an inbound message reusing the id of one we sent does not touch the sent row', async () => {
    await recordMessage(app.db, app.retention, {
      orgId: org.orgId,
      sessionId,
      chatId: VICTIM,
      engineMessageId: 'OUT1',
      direction: 'outbound',
      type: 'text',
      body: 'enviado',
      toJid: VICTIM,
      status: 'sent',
      occurredAt: new Date(),
    })
    await deliver({ engineMessageId: 'OUT1', chatId: ATTACKER, fromJid: ATTACKER })

    const stored = await rows('OUT1')
    expect(stored.map((r) => r.direction).sort()).toEqual(['inbound', 'outbound'])
    expect(stored.find((r) => r.direction === 'outbound')?.fromPhone).toBeNull()
  })

  it('the echo of our own send merges into the sent row', async () => {
    await recordMessage(app.db, app.retention, {
      orgId: org.orgId,
      sessionId,
      chatId: VICTIM,
      engineMessageId: 'ECHO1',
      direction: 'outbound',
      type: 'text',
      body: 'enviado',
      toJid: VICTIM,
      status: 'sent',
      occurredAt: new Date(),
    })
    await deliver({
      engineMessageId: 'ECHO1',
      chatId: '123456789@lid',
      fromJid: null,
      fromMe: true,
    })
    expect(await rows('ECHO1')).toHaveLength(1)
  })

  it('a receipt from another chat does not advance the trail', async () => {
    await recordMessage(app.db, app.retention, {
      orgId: org.orgId,
      sessionId,
      chatId: VICTIM,
      engineMessageId: 'ACK1',
      direction: 'outbound',
      type: 'text',
      body: 'x',
      toJid: VICTIM,
      status: 'sent',
      occurredAt: new Date(),
    })
    const base = {
      orgId: org.orgId,
      sessionId,
      engineMessageId: 'ACK1',
      status: 'read' as const,
      occurredAt: new Date(),
    }

    expect(await recordStatus(app.db, { ...base, chatId: ATTACKER })).toBe(false)
    expect(await recordStatus(app.db, { ...base, chatId: VICTIM })).toBe(true)
  })

  /**
   * The same message addressed by phone once and by LID the next time (a
   * redelivery, the offline queue) is one message: one row, one announcement.
   */
  it.each([
    ['PN then LID', 'PNLID1', false],
    ['LID then PN', 'LIDPN1', true],
  ])('%s is one row and one webhook', async (_label, id, lidFirst) => {
    const lid = '987654321@lid'
    const byPhone = { engineMessageId: id, chatId: VICTIM, fromJid: VICTIM }
    const byLid = {
      engineMessageId: id,
      chatId: lid,
      chatIdAlt: VICTIM,
      fromJid: lid,
      fromJidAlt: VICTIM,
      offline: true,
    }
    for (const copy of lidFirst ? [byLid, byPhone] : [byPhone, byLid]) await deliver(copy)

    expect(await rows(id)).toHaveLength(1)
    expect((await announced()).filter((p) => p.messageId === id)).toHaveLength(1)
  })

  it('two copies of one event at the same moment are announced once', async () => {
    await Promise.all([
      deliver({ engineMessageId: 'TWIN1' }),
      deliver({ engineMessageId: 'TWIN1' }),
    ])
    expect((await announced()).filter((p) => p.messageId === 'TWIN1')).toHaveLength(1)
  })

  it('what arrived through the offline queue is announced, flagged as offline', async () => {
    await deliver({ engineMessageId: 'OFF1', offline: true })
    const payload = (await announced()).find((p) => p.messageId === 'OFF1')
    expect(payload).toMatchObject({ offline: true, history: false })
  })

  it('media is downloaded by row, and an ambiguous WhatsApp id is refused', async () => {
    const auth = { authorization: `Bearer ${org.token}` }
    const ambiguous = await app.inject({
      method: 'GET',
      url: `/v1/sessions/${sessionId}/messages/DUP1/media`,
      headers: auth,
    })
    expect(ambiguous.statusCode).toBe(409)

    const [victim] = (await rows('DUP1')).filter((r) => r.chatId === VICTIM)
    const byRow = await app.inject({
      method: 'GET',
      url: `/v1/sessions/${sessionId}/messages/${victim?.id}/media`,
      headers: auth,
    })
    // The victim's row has no media, and the attacker's file is not served for it.
    expect(byRow.statusCode).toBe(404)
  })
})
