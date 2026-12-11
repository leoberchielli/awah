import { randomUUID } from 'node:crypto'
import { eq, schema } from '@awah/db'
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
 * The retest's case: a claim recovered while the first attempt sat in the
 * risk engine's wait. The ownership check ran only after `adapter.send`, so
 * the first attempt still sent, and the attempt that replaced it sent again.
 */
describe.skipIf(!hasInfra)('a recovered claim never reaches the engine', () => {
  let app: FastifyInstance
  let org: SeededOrg
  let sessionId: string

  beforeAll(async () => {
    app = await buildApp(loadEnv())
    await app.ready()
    org = await seedOrg(app.db)
    sessionId = await createSession(app.db, org.orgId)
  })

  afterAll(async () => {
    await org?.cleanup()
    await app?.close()
  })

  it('does not send once another attempt holds the row', async () => {
    const sent: string[] = []
    const adapter = {
      isReady: () => true,
      sendPresence: async () => {},
      send: async (chatId: string) => {
        sent.push(chatId)
        return { engineMessageId: `E-${randomUUID()}`, timestamp: new Date() }
      },
    }
    const decision = {
      action: 'allowed',
      delayMs: 400,
      typingMs: 0,
      availableAt: null,
      reason: 'ok',
      score: 0,
      usage: {},
      limits: {},
      isNewContact: false,
      reservation: null,
    }
    const dispatcher = new OutboxDispatcher({
      db: app.db,
      sessions: {
        adapterFor: () => adapter,
        activeSessionIds: () => [sessionId],
      } as unknown as SessionManager,
      risk: {
        evaluate: async () => decision,
        releaseReservation: async () => {},
        recordSent: async () => {},
      } as unknown as RiskEngine,
      logger: quiet,
      intervalMs: 60_000,
      batchSize: 5,
      maxConcurrent: 5,
      stuckAfterMs: 60_000,
      onDelivered: async () => {},
      onDead: async () => {},
      onRiskDecision: async () => {},
      media: { maxBytes: 1024 },
    })

    const { row } = await new OutboxRepository(app.db, org.orgId).enqueue({
      sessionId,
      chatId: '5511900000077@s.whatsapp.net',
      clientMessageId: randomUUID(),
      type: 'text',
      payload: { text: 'uma vez só' },
    })

    // The first attempt claims and goes into the 400 ms wait.
    // One cycle by hand, so no second cycle picks the row up again.
    const internals = dispatcher as unknown as { stopped: boolean; tick: () => Promise<void> }
    internals.stopped = false
    await internals.tick()
    internals.stopped = true
    await sleep(100)

    // Meanwhile the row is recovered as stuck and claimed by another worker.
    await app.db
      .update(schema.outboxMessages)
      .set({ status: 'queued', claimId: null })
      .where(eq(schema.outboxMessages.id, row.id))
    const [second] = await claimOutbox(app.db, [sessionId], 10)
    expect(second?.id).toBe(row.id)

    await sleep(600)
    expect(sent).toEqual([])
  })
})
