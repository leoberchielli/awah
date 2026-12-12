import { randomUUID } from 'node:crypto'
import { and, eq, schema, sql } from '@awah/db'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app'
import { loadEnv } from '../../src/env'
import { OutboxDispatcher } from '../../src/messaging/dispatcher'
import { claimOutbox } from '../../src/messaging/queue'
import { OutboxRepository } from '../../src/repos/outbox'
import type { RiskEngine } from '../../src/risk/engine'
import type { SessionManager } from '../../src/sessions/manager'
import { createSession, type SeededOrg, seedOrg } from './helpers'

const hasInfra = Boolean(process.env.DATABASE_URL && process.env.REDIS_URL)
const quiet = { info: () => {}, warn: () => {}, error: () => {} }
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * The retests' cases: tenants whose media.url never answers hold send slots
 * until the download deadline. A share computed only for new claims let
 * tenants arriving one after another (25 + 24 + 1), or many small ones, take
 * every slot; another tenant's text waited 11–28 s.
 */
describe.skipIf(!hasInfra)('send slots shared across tenants', () => {
  let app: FastifyInstance
  let second: FastifyInstance
  const orgs: SeededOrg[] = []

  beforeAll(async () => {
    app = await buildApp(loadEnv())
    await app.ready()
    // A second instance against the same database and Redis: another replica.
    second = await buildApp(loadEnv())
    await second.ready()
  })

  afterAll(async () => {
    for (const org of orgs) await org.cleanup()
    await second?.close()
    await app?.close()
  })

  const hanging = ((_url: string | URL, init?: RequestInit) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
    })) as unknown as typeof fetch

  function dispatcherOn(
    db: FastifyInstance['db'],
    sessions: () => string[],
    sentAt: Map<string, number>,
    orgShare = 0.2,
  ) {
    const adapter = {
      isReady: () => true,
      sendPresence: async () => {},
      send: async (chatId: string) => {
        sentAt.set(chatId, Date.now())
        return { engineMessageId: `E-${randomUUID()}`, timestamp: new Date() }
      },
    }
    return new OutboxDispatcher({
      db,
      sessions: {
        adapterFor: () => adapter,
        activeSessionIds: sessions,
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
      intervalMs: 50,
      batchSize: 25,
      maxConcurrent: 50,
      orgShare,
      reserveShare: 0.2,
      maxPerSession: 10,
      stuckAfterMs: 120_000,
      onDelivered: async () => {},
      onDead: async () => {},
      onRiskDecision: async () => {},
      media: {
        maxBytes: 1024 * 1024,
        timeoutMs: 10_000,
        fetchImpl: hanging,
        resolve: async () => ['93.184.216.34'],
      },
    })
  }

  /** An organization with `items` hanging media sends, spread over enough sessions. */
  async function attacker(
    db: FastifyInstance['db'],
    items: number,
    sessions: string[],
    sessionCount = Math.ceil(items / 10),
  ) {
    const org = await seedOrg(db)
    orgs.push(org)
    const own: string[] = []
    for (let i = 0; i < sessionCount; i++) own.push(await createSession(db, org.orgId))
    sessions.push(...own)
    const outbox = new OutboxRepository(db, org.orgId)
    for (let i = 0; i < items; i++) {
      await outbox.enqueue({
        sessionId: own[i % own.length] as string,
        chatId: `5511${String(orgs.length).padStart(3, '0')}${String(i).padStart(5, '0')}@s.whatsapp.net`,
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
    return org
  }

  async function victimWait(
    db: FastifyInstance['db'],
    sessions: string[],
    sentAt: Map<string, number>,
  ) {
    const victim = await seedOrg(db)
    orgs.push(victim)
    const session = await createSession(db, victim.orgId)
    sessions.push(session)
    const chat = `5511988${randomUUID().slice(0, 6).replace(/\D/g, '7')}@s.whatsapp.net`
    const queuedAt = Date.now()
    await new OutboxRepository(db, victim.orgId).enqueue({
      sessionId: session,
      chatId: chat,
      clientMessageId: randomUUID(),
      type: 'text',
      payload: { content: { kind: 'text', text: 'oi' } },
    })
    while (!sentAt.has(chat) && Date.now() - queuedAt < 5000) await sleep(20)
    return (sentAt.get(chat) ?? Number.POSITIVE_INFINITY) - queuedAt
  }

  it.each([
    { label: 'one tenant with 60', tenants: [60], staggerMs: 0 },
    { label: 'three tenants arriving one after another', tenants: [60, 60, 60], staggerMs: 600 },
    { label: '25 tenants with 2 each', tenants: Array.from({ length: 25 }, () => 2), staggerMs: 0 },
  ])(
    "$label: another tenant's text goes out within a cycle",
    async ({ tenants, staggerMs }) => {
      const sentAt = new Map<string, number>()
      const sessions: string[] = []
      const dispatcher = dispatcherOn(app.db, () => sessions, sentAt)
      dispatcher.start()
      for (const items of tenants) {
        await attacker(app.db, items, sessions)
        if (staggerMs) await sleep(staggerMs)
      }
      await sleep(600)
      const waited = await victimWait(app.db, sessions, sentAt)
      await dispatcher.stop(12_000)
      expect(waited).toBeLessThan(1000)
    },
    60_000,
  )

  /**
   * One organization with several sessions (the single-tenant setting,
   * OUTBOX_ORG_SHARE=1): a session full of hanging sends filled the
   * organization's candidates before the session ceiling was applied, and
   * another session waited with 40 slots free.
   */
  it("one full session does not hide the organization's other sessions", async () => {
    const sentAt = new Map<string, number>()
    const sessions: string[] = []
    const dispatcher = dispatcherOn(app.db, () => sessions, sentAt, 1)
    const org = await attacker(app.db, 100, sessions, 1)
    dispatcher.start()
    await sleep(600)
    const other = await createSession(app.db, org.orgId)
    sessions.push(other)
    const chat = '5511977770000@s.whatsapp.net'
    const queuedAt = Date.now()
    await new OutboxRepository(app.db, org.orgId).enqueue({
      sessionId: other,
      chatId: chat,
      clientMessageId: randomUUID(),
      type: 'text',
      payload: { content: { kind: 'text', text: 'oi' } },
    })
    while (!sentAt.has(chat) && Date.now() - queuedAt < 5000) await sleep(20)
    await dispatcher.stop(12_000)
    expect((sentAt.get(chat) ?? Number.POSITIVE_INFINITY) - queuedAt).toBeLessThan(1000)
  }, 60_000)

  /**
   * One organization, companies as sessions (the ICSIS layout): five sessions
   * holding every slot the organization could use kept a sixth waiting 42 s.
   */
  it('a new session of a busy organization goes out on the next cycle', async () => {
    const sentAt = new Map<string, number>()
    const sessions: string[] = []
    const dispatcher = dispatcherOn(app.db, () => sessions, sentAt, 1)
    const org = await attacker(app.db, 100, sessions, 5)
    dispatcher.start()
    await sleep(800)
    const sixth = await createSession(app.db, org.orgId)
    sessions.push(sixth)
    const chat = '5511966660000@s.whatsapp.net'
    const queuedAt = Date.now()
    await new OutboxRepository(app.db, org.orgId).enqueue({
      sessionId: sixth,
      chatId: chat,
      clientMessageId: randomUUID(),
      type: 'text',
      payload: { content: { kind: 'text', text: 'oi' } },
    })
    while (!sentAt.has(chat) && Date.now() - queuedAt < 5000) await sleep(20)
    await dispatcher.stop(12_000)
    expect((sentAt.get(chat) ?? Number.POSITIVE_INFINITY) - queuedAt).toBeLessThan(1000)
  }, 60_000)

  /** A transaction stalled while holding the claim lock stopped every claim on every replica. */
  it('a claim stuck behind the lock gives up this cycle instead of waiting', async () => {
    let release: () => void = () => {}
    const held = app.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('awah:outbox:claim', 0))`)
      await new Promise<void>((resolve) => {
        release = resolve
      })
    })
    await sleep(200)
    const org = await seedOrg(second.db)
    orgs.push(org)
    const session = await createSession(second.db, org.orgId)
    const started = Date.now()
    const claimed = await claimOutbox(second.db, [session], 10)
    const waited = Date.now() - started
    release()
    await held
    expect(claimed).toEqual([])
    expect(waited).toBeLessThan(3500)
  }, 30_000)

  /**
   * Two replicas: what is in flight is read from the database, so one
   * organization's ceiling is the same across both, and a newcomer still finds
   * a slot on either.
   */
  it('holds across two replicas against the same database', async () => {
    const sentAt = new Map<string, number>()
    const sessions: string[] = []
    const one = dispatcherOn(app.db, () => sessions, sentAt)
    const two = dispatcherOn(second.db, () => sessions, sentAt)
    one.start()
    two.start()
    const org = await attacker(app.db, 60, sessions)
    await sleep(800)
    const [busy] = await app.db
      .select({ n: sql<number>`count(*)::int` })
      .from(schema.outboxMessages)
      .where(
        and(
          eq(schema.outboxMessages.orgId, org.orgId),
          eq(schema.outboxMessages.status, 'sending'),
        ),
      )
    const waited = await victimWait(second.db, sessions, sentAt)
    await one.stop(12_000)
    await two.stop(12_000)
    // A fifth of one node's 50 slots, across both replicas together.
    expect(busy?.n).toBe(10)
    expect(waited).toBeLessThan(1000)
  }, 60_000)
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
