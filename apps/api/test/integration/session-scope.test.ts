import { randomUUID } from 'node:crypto'
import { eq, schema } from '@awah/db'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app'
import { loadEnv } from '../../src/env'
import { OutboxRepository } from '../../src/repos/outbox'
import { createApiKey, createSession, type SeededOrg, seedOrg } from './helpers'

const hasInfra = Boolean(process.env.DATABASE_URL && process.env.REDIS_URL)

/**
 * Sessions belong to an org, and a key can be limited to some of them. Both
 * fences used to be checked route by route, and the routes that forgot let an
 * operator of one org stop, log out or read the QR of another org's session,
 * and a scoped key read and act on every session of its own org.
 */
describe.skipIf(!hasInfra)('who reaches which session', () => {
  let app: FastifyInstance
  let mine: SeededOrg
  let other: SeededOrg
  let inside: string
  let outside: string
  let foreign: string
  let scopedToken: string

  const as = (token: string) => ({ authorization: `Bearer ${token}` })

  beforeAll(async () => {
    app = await buildApp(loadEnv())
    await app.ready()
    mine = await seedOrg(app.db, { role: 'admin' })
    other = await seedOrg(app.db, { role: 'admin' })
    inside = await createSession(app.db, mine.orgId)
    outside = await createSession(app.db, mine.orgId)
    foreign = await createSession(app.db, other.orgId)
    scopedToken = await createApiKey(app.db, mine.orgId, {
      role: 'admin',
      sessionScope: [inside],
    })

    // Something to find in each table, in each session.
    for (const sessionId of [inside, outside]) {
      await new OutboxRepository(app.db, mine.orgId).enqueue({
        sessionId,
        chatId: '5511900000000@s.whatsapp.net',
        clientMessageId: `seed-${sessionId}`,
        type: 'text',
        payload: { text: `de ${sessionId}` },
      })
      await app.db.insert(schema.messages).values({
        orgId: mine.orgId,
        sessionId,
        chatId: '5511900000000@s.whatsapp.net',
        engineMessageId: `m-${sessionId}`,
        direction: 'inbound',
        type: 'text',
        fromJid: '5511900000000@s.whatsapp.net',
        body: `corpo de ${sessionId}`,
        occurredAt: new Date(),
      })
      await app.db.insert(schema.riskEvents).values({
        orgId: mine.orgId,
        sessionId,
        action: 'allowed',
        score: 1,
        reason: 'x',
      })
    }
  })

  afterAll(async () => {
    await mine?.cleanup()
    await other?.cleanup()
    await app?.close()
  })

  describe('another org', () => {
    it.each([
      ['POST', 'stop'],
      ['POST', 'logout'],
      ['POST', 'start'],
      ['GET', 'qr'],
    ] as const)('%s /v1/sessions/:id/%s answers 404 and changes nothing', async (method, path) => {
      // The state the call would have changed, so a write would show.
      const before = path === 'start' ? 'stopped' : 'running'
      await app.db
        .update(schema.sessions)
        .set({ desiredState: before })
        .where(eq(schema.sessions.id, foreign))

      const response = await app.inject({
        method,
        url: `/v1/sessions/${foreign}/${path}`,
        headers: as(mine.token),
      })
      expect(response.statusCode).toBe(404)

      const [row] = await app.db
        .select({ desired: schema.sessions.desiredState })
        .from(schema.sessions)
        .where(eq(schema.sessions.id, foreign))
      expect(row?.desired).toBe(before)
    })

    it('the manager itself refuses instead of matching nothing', async () => {
      await expect(app.sessions.stop(mine.orgId, foreign, { logout: true })).rejects.toThrow(
        'not found',
      )
      expect(await app.sessions.currentQr(mine.orgId, foreign)).toBeNull()
    })
  })

  describe('a key limited to one session', () => {
    it('answers 404 for every route under another session', async () => {
      for (const [method, path] of [
        ['GET', ''],
        ['POST', '/stop'],
        ['GET', '/qr'],
        ['GET', '/risk'],
        ['POST', '/messages/redeliver'],
        ['PUT', '/integrations/http'],
      ] as const) {
        const response = await app.inject({
          method,
          url: `/v1/sessions/${outside}${path}`,
          headers: as(scopedToken),
          payload: method === 'GET' ? undefined : { since: new Date().toISOString() },
        })
        expect(response.statusCode, `${method} ${path}`).toBe(404)
      }
    })

    it('lists only its own session in history, outbox and risk events', async () => {
      const history = await app.inject({ url: '/v1/messages', headers: as(scopedToken) })
      const sessions = new Set(
        history.json().messages.map((m: { sessionId: string }) => m.sessionId),
      )
      expect([...sessions]).toEqual([inside])

      const outbox = await app.inject({ url: '/v1/outbox', headers: as(scopedToken) })
      expect(outbox.json().items.every((i: { sessionId: string }) => i.sessionId === inside)).toBe(
        true,
      )

      const risk = await app.inject({ url: '/v1/risk/events', headers: as(scopedToken) })
      expect(risk.json().events.every((e: { sessionId: string }) => e.sessionId === inside)).toBe(
        true,
      )
      expect(risk.json().events.length).toBeGreaterThan(0)
    })

    it('a sessionId filter outside the scope is a 404, not an empty list', async () => {
      for (const url of [
        `/v1/messages?sessionId=${outside}`,
        `/v1/outbox?sessionId=${outside}`,
        `/v1/risk/events?sessionId=${outside}`,
        `/v1/kpi/delivery?sessionId=${outside}`,
      ]) {
        const response = await app.inject({ url, headers: as(scopedToken) })
        expect(response.statusCode, url).toBe(404)
      }
    })

    it("cannot read another session's send by id", async () => {
      const outsideSend = await new OutboxRepository(app.db, mine.orgId).findByClientId(
        `seed-${outside}`,
      )
      const response = await app.inject({
        url: `/v1/outbox/${outsideSend?.id}`,
        headers: as(scopedToken),
      })
      expect(response.statusCode).toBe(404)
    })

    it('cannot create sessions', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/v1/sessions',
        headers: as(scopedToken),
        payload: { name: `nova-${randomUUID().slice(0, 6)}`, engine: 'baileys' },
      })
      expect(response.statusCode).toBe(403)
    })

    it('subscribes only within its scope, and sees only those subscriptions', async () => {
      const orgWide = await app.inject({
        method: 'POST',
        url: '/v1/webhooks',
        headers: as(scopedToken),
        payload: { url: 'https://example.com/all', events: ['*'] },
      })
      expect(orgWide.statusCode).toBe(403)

      const elsewhere = await app.inject({
        method: 'POST',
        url: '/v1/webhooks',
        headers: as(scopedToken),
        payload: { url: 'https://example.com/x', events: ['*'], sessionScope: [outside] },
      })
      expect(elsewhere.statusCode).toBe(403)

      const own = await app.inject({
        method: 'POST',
        url: '/v1/webhooks',
        headers: as(scopedToken),
        payload: { url: 'https://example.com/own', events: ['*'], sessionScope: [inside] },
      })
      expect(own.statusCode).toBe(201)

      // One made by an unscoped key, observing the whole org.
      const wide = await app.inject({
        method: 'POST',
        url: '/v1/webhooks',
        headers: as(mine.token),
        payload: { url: 'https://example.com/wide', events: ['*'] },
      })
      const wideId = wide.json().webhook.id

      const listed = await app.inject({ url: '/v1/webhooks', headers: as(scopedToken) })
      const urls = listed.json().webhooks.map((w: { url: string }) => w.url)
      expect(urls).toEqual(['https://example.com/own'])

      const widen = await app.inject({
        method: 'PATCH',
        url: `/v1/webhooks/${own.json().webhook.id}`,
        headers: as(scopedToken),
        payload: { sessionScope: null },
      })
      expect(widen.statusCode).toBe(403)

      const removeWide = await app.inject({
        method: 'DELETE',
        url: `/v1/webhooks/${wideId}`,
        headers: as(scopedToken),
      })
      expect(removeWide.statusCode).toBe(404)
    })
  })
})
