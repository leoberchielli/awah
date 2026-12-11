import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app'
import { loadEnv } from '../../src/env'
import { OutboxDispatcher } from '../../src/messaging/dispatcher'
import { OutboxRepository } from '../../src/repos/outbox'
import type { RiskEngine } from '../../src/risk/engine'
import type { SessionManager } from '../../src/sessions/manager'
import { createSession, type SeededOrg, seedOrg } from './helpers'

const hasInfra = Boolean(process.env.DATABASE_URL && process.env.REDIS_URL)
const quiet = { info: () => {}, warn: () => {}, error: () => {} }
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * The retest's case: one tenant queued sends whose media.url never answers.
 * The download runs inside the send slot and the claim had no share per
 * tenant, so sixty of them held all fifty slots and another tenant's text
 * waited about thirty seconds.
 */
describe.skipIf(!hasInfra)('send slots shared across tenants', () => {
  let app: FastifyInstance
  let attacker: SeededOrg
  let victim: SeededOrg
  const attackerSessions: string[] = []
  let victimSession: string

  beforeAll(async () => {
    app = await buildApp(loadEnv())
    await app.ready()
    attacker = await seedOrg(app.db)
    victim = await seedOrg(app.db)
    for (let i = 0; i < 6; i++) attackerSessions.push(await createSession(app.db, attacker.orgId))
    victimSession = await createSession(app.db, victim.orgId)
  })

  afterAll(async () => {
    await attacker?.cleanup()
    await victim?.cleanup()
    await app?.close()
  })

  it("a tenant whose media never downloads does not hold the other tenant's text", async () => {
    const sentAt = new Map<string, number>()
    const adapter = {
      isReady: () => true,
      sendPresence: async () => {},
      send: async (chatId: string) => {
        sentAt.set(chatId, Date.now())
        return { engineMessageId: `E-${randomUUID()}`, timestamp: new Date() }
      },
    }
    // A media.url that accepts and never answers, until the deadline aborts it.
    const hanging = ((_url: string | URL, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
      })) as unknown as typeof fetch

    const dispatcher = new OutboxDispatcher({
      db: app.db,
      sessions: {
        adapterFor: () => adapter,
        activeSessionIds: () => [...attackerSessions, victimSession],
      } as unknown as SessionManager,
      risk: {
        evaluate: async () => ({
          action: 'allowed',
          delayMs: 0,
          typingMs: 0,
          availableAt: null,
          reason: 'ok',
          score: 0,
          usage: {},
          limits: {},
          isNewContact: false,
          reservation: null,
        }),
        releaseReservation: async () => {},
        recordSent: async () => {},
      } as unknown as RiskEngine,
      logger: quiet,
      intervalMs: 20,
      batchSize: 25,
      maxConcurrent: 50,
      maxPerOrg: 25,
      maxPerSession: 10,
      stuckAfterMs: 120_000,
      onDelivered: async () => {},
      onDead: async () => {},
      onRiskDecision: async () => {},
      media: {
        maxBytes: 1024 * 1024,
        timeoutMs: 8000,
        fetchImpl: hanging,
        resolve: async () => ['93.184.216.34'],
      },
    })

    const outbox = new OutboxRepository(app.db, attacker.orgId)
    for (let i = 0; i < 60; i++) {
      await outbox.enqueue({
        sessionId: attackerSessions[i % attackerSessions.length] as string,
        chatId: `55119000${String(i).padStart(5, '0')}@s.whatsapp.net`,
        clientMessageId: randomUUID(),
        type: 'image',
        payload: {
          content: {
            kind: 'image',
            media: { url: 'https://cdn.example.com/never.jpg', mimeType: 'image/jpeg' },
          },
        },
      })
    }

    dispatcher.start()
    // Let the attacker's sends take their slots first.
    await sleep(500)

    const victimChat = '5511988880000@s.whatsapp.net'
    const queuedAt = Date.now()
    await new OutboxRepository(app.db, victim.orgId).enqueue({
      sessionId: victimSession,
      chatId: victimChat,
      clientMessageId: randomUUID(),
      type: 'text',
      payload: { content: { kind: 'text', text: 'oi' } },
    })
    while (!sentAt.has(victimChat) && Date.now() - queuedAt < 6000) await sleep(20)
    await dispatcher.stop(10_000)

    expect(sentAt.has(victimChat)).toBe(true)
    expect((sentAt.get(victimChat) ?? Number.POSITIVE_INFINITY) - queuedAt).toBeLessThan(2000)
  }, 30_000)
})

/**
 * The bypass also skips the pacing that keeps one tenant from flooding the
 * send slots; it was accepted from any key that could send.
 */
describe.skipIf(!hasInfra)('skipping the risk engine', () => {
  let app: FastifyInstance
  let operator: SeededOrg
  let admin: SeededOrg

  beforeAll(async () => {
    app = await buildApp(loadEnv())
    await app.ready()
    operator = await seedOrg(app.db, { role: 'operator' })
    admin = await seedOrg(app.db, { role: 'admin' })
  })

  afterAll(async () => {
    await operator?.cleanup()
    await admin?.cleanup()
    await app?.close()
  })

  const send = async (org: SeededOrg, bypass: boolean) => {
    const sessionId = await createSession(app.db, org.orgId)
    return app.inject({
      method: 'POST',
      url: `/v1/sessions/${sessionId}/messages`,
      headers: {
        authorization: `Bearer ${org.token}`,
        ...(bypass ? { 'x-awah-bypass-risk': 'true' } : {}),
      },
      payload: { chatId: '5511999990000', text: 'oi' },
    })
  }

  it('needs the admin role', async () => {
    expect((await send(operator, false)).statusCode).toBe(202)
    expect((await send(operator, true)).statusCode).toBe(403)
    expect((await send(admin, true)).statusCode).toBe(202)
  })
})
