import { randomUUID } from 'node:crypto'
import { eq, schema } from '@awah/db'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app'
import type { CommandBus } from '../../src/cluster/commands'
import type { SessionLease } from '../../src/cluster/lease'
import type { QrCache } from '../../src/cluster/qr-cache'
import type { EngineAdapter, EngineEvent } from '../../src/engines/types'
import { loadEnv } from '../../src/env'
import { SessionManager } from '../../src/sessions/manager'
import { type SeededOrg, seedOrg } from './helpers'

const hasInfra = Boolean(process.env.DATABASE_URL && process.env.REDIS_URL)

const quiet = { info: () => {}, warn: () => {}, error: () => {} }
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const REPLACED: EngineEvent = {
  type: 'closed',
  rawCode: 440,
  cause: 'Session taken over elsewhere',
  shouldReconnect: false,
  loggedOut: false,
}

/**
 * The loop this keeps from coming back: a slow Redis made the node step down
 * and adopt the session again half a second later. The close of the old socket
 * was still being handled, looked the session up by id and removed the entry of
 * the new one. Nobody renewed the lease, it expired, the scanner adopted again,
 * WhatsApp replaced the now unmanaged socket with a 440 — and that 440 removed
 * the next entry. One reconnection every 20 seconds, for eleven hours.
 */
describe.skipIf(!hasInfra)('events from a connection that was already replaced', () => {
  let app: FastifyInstance
  let org: SeededOrg

  beforeAll(async () => {
    app = await buildApp(loadEnv())
    await app.ready()
    org = await seedOrg(app.db)
  })

  afterAll(async () => {
    await org?.cleanup()
    await app?.close()
  })

  function setup() {
    const lease = { renews: true }
    const manager = new SessionManager({
      db: app.db,
      logger: quiet,
      nodeId: 'awah-test',
      encryptionKey: Buffer.from(app.env.ENCRYPTION_KEY, 'base64'),
      engineLogLevel: 'silent',
      lease: {
        ttl: 60_000,
        acquire: async () => true,
        renew: async () => lease.renews,
        release: async () => {},
        owner: async () => 'awah-test',
        owners: async () => new Map(),
      } as unknown as SessionLease,
      qrCache: {
        publish: async () => {},
        clear: async () => {},
        read: async () => null,
      } as unknown as QrCache,
      commands: { claim: async () => {}, unclaim: async () => {} } as unknown as CommandBus,
      leaseRenewMs: 50,
    })
    return { manager, lease }
  }

  async function simulatorSession() {
    const [row] = await app.db
      .insert(schema.sessions)
      .values({ orgId: org.orgId, name: `sim-${randomUUID().slice(0, 8)}`, engine: 'simulator' })
      .returning({ id: schema.sessions.id })
    return row?.id as string
  }

  async function statusOf(sessionId: string) {
    const [row] = await app.db
      .select({ status: schema.sessions.status })
      .from(schema.sessions)
      .where(eq(schema.sessions.id, sessionId))
    return row?.status
  }

  const until = async (condition: () => boolean | Promise<boolean>) => {
    for (let i = 0; i < 100 && !(await condition()); i++) await sleep(20)
    expect(await condition()).toBe(true)
  }

  const emit = (adapter: EngineAdapter | null, event: EngineEvent) =>
    (adapter as unknown as { onEvent: (event: EngineEvent) => void }).onEvent(event)

  /** Loses the lease once, as a Redis that answered too late does. */
  async function stepDown({ manager, lease }: ReturnType<typeof setup>, sessionId: string) {
    lease.renews = false
    await until(() => !manager.isRunning(sessionId))
    lease.renews = true
  }

  it('a 440 from the old socket leaves the new connection alone', async () => {
    const context = setup()
    const { manager } = context
    const sessionId = await simulatorSession()
    await manager.start(org.orgId, sessionId)
    const old = manager.adapterFor(sessionId)

    await stepDown(context, sessionId)
    await until(async () => (await statusOf(sessionId)) === 'disconnected')
    expect(await manager.adopt(org.orgId, sessionId)).toBe(true)
    const current = manager.adapterFor(sessionId)
    await until(async () => (await statusOf(sessionId)) === 'connected')

    const announced: string[] = []
    manager.onStatusChange(async (_context, { status }) => {
      announced.push(status)
    })
    emit(old, REPLACED)
    await sleep(300)

    expect(manager.adapterFor(sessionId)).toBe(current)
    expect(await statusOf(sessionId)).toBe('connected')
    expect(announced).toEqual([])
    await manager.stop(org.orgId, sessionId)
  }, 15_000)

  it('a close still being handled does not remove the session adopted meanwhile', async () => {
    const context = setup()
    const { manager } = context
    const sessionId = await simulatorSession()
    await manager.start(org.orgId, sessionId)
    await until(async () => (await statusOf(sessionId)) === 'connected')

    // Holds the handling of the close halfway, as a slow database did.
    let finish = () => {}
    const held = new Promise<void>((resolve) => {
      finish = resolve
    })
    let holding = false
    manager.onStatusChange(async (_context, { status }) => {
      if (status !== 'disconnected' || holding) return
      holding = true
      await held
    })

    await stepDown(context, sessionId)
    await until(() => holding)
    expect(await manager.adopt(org.orgId, sessionId)).toBe(true)
    const current = manager.adapterFor(sessionId)
    await until(async () => (await statusOf(sessionId)) === 'connected')

    finish()
    await sleep(300)

    expect(manager.adapterFor(sessionId)).toBe(current)
    expect(await statusOf(sessionId)).toBe('connected')
    await manager.stop(org.orgId, sessionId)
  }, 15_000)

  it('a 440 on the current connection still lets the session go', async () => {
    const { manager } = setup()
    const sessionId = await simulatorSession()
    await manager.start(org.orgId, sessionId)
    await until(async () => (await statusOf(sessionId)) === 'connected')

    emit(manager.adapterFor(sessionId), REPLACED)

    await until(() => !manager.isRunning(sessionId))
    await until(async () => (await statusOf(sessionId)) === 'disconnected')
  }, 15_000)
})
