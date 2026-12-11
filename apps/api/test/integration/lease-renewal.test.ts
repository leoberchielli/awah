import { randomUUID } from 'node:crypto'
import { schema } from '@awah/db'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app'
import type { CommandBus } from '../../src/cluster/commands'
import type { SessionLease } from '../../src/cluster/lease'
import type { QrCache } from '../../src/cluster/qr-cache'
import { loadEnv } from '../../src/env'
import { SessionManager } from '../../src/sessions/manager'
import { type SeededOrg, seedOrg } from './helpers'

const hasInfra = Boolean(process.env.DATABASE_URL && process.env.REDIS_URL)

const quiet = { info: () => {}, warn: () => {}, error: () => {} }
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Redis going away does not stop the lease from expiring there. A node that
 * swallowed the renewal error kept its socket after the lease was gone, and
 * the failover scanner of another node could open a second one on the same
 * auth state — the 440 loop the lease exists to prevent.
 */
describe.skipIf(!hasInfra)('ownership renewal when Redis is unreachable', () => {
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

  function managerWith(
    renew: () => Promise<boolean>,
    cleanup: () => Promise<void> = () => Promise.reject(new Error('connect ECONNREFUSED')),
    acquireDelayMs = 0,
  ) {
    const lease = {
      ttl: 2000,
      acquire: async () => {
        await sleep(acquireDelayMs)
        return true
      },
      renew,
      release: cleanup,
      owner: async () => 'awah-test',
      owners: async () => new Map(),
    } as unknown as SessionLease
    return new SessionManager({
      db: app.db,
      logger: quiet,
      nodeId: 'awah-test',
      encryptionKey: Buffer.from(app.env.ENCRYPTION_KEY, 'base64'),
      engineLogLevel: 'silent',
      lease,
      qrCache: {
        publish: async () => {},
        clear: async () => {},
        read: async () => null,
      } as unknown as QrCache,
      commands: { claim: async () => {}, unclaim: cleanup } as unknown as CommandBus,
      leaseRenewMs: 100,
    })
  }

  async function simulatorSession() {
    const [row] = await app.db
      .insert(schema.sessions)
      .values({ orgId: org.orgId, name: `sim-${randomUUID().slice(0, 8)}`, engine: 'simulator' })
      .returning({ id: schema.sessions.id })
    return row?.id as string
  }

  it('closes the socket before the lease can expire', async () => {
    const manager = managerWith(() => Promise.reject(new Error('connect ECONNREFUSED')))
    const sessionId = await simulatorSession()
    await manager.start(org.orgId, sessionId)
    expect(manager.isRunning(sessionId)).toBe(true)

    // Well inside the TTL it holds on: a blip is not a reason to drop.
    await sleep(300)
    expect(manager.isRunning(sessionId)).toBe(true)

    // Past TTL minus one renewal interval, it lets go.
    for (let i = 0; i < 40 && manager.isRunning(sessionId); i++) await sleep(100)
    expect(manager.isRunning(sessionId)).toBe(false)
  }, 15_000)

  /**
   * A partition that drops packets never answers: the renewal hangs instead of
   * failing, and the node used to keep its socket forever. Releasing the lease
   * and unclaiming the bus hang the same way, and must not hold the socket
   * open either. The socket has to be closed before the lease could have
   * expired — before another node could adopt the session.
   */
  it('closes the socket in time when Redis never answers', async () => {
    const never = () => new Promise<never>(() => {})
    const manager = managerWith(never, never)
    const sessionId = await simulatorSession()
    const acquiredAt = Date.now()
    await manager.start(org.orgId, sessionId)
    const adapter = manager.adapterFor(sessionId)
    expect(adapter?.isReady()).toBe(true)

    while (manager.isRunning(sessionId) && Date.now() - acquiredAt < 4000) await sleep(20)
    const closedAfter = Date.now() - acquiredAt

    expect(manager.isRunning(sessionId)).toBe(false)
    expect(adapter?.isReady()).toBe(false)
    // The lease (TTL 2000 ms from acquisition) could not have expired yet.
    expect(closedAfter).toBeLessThan(2000)
  }, 15_000)

  /**
   * The lease may have been written at any moment of a slow acquire. Counting
   * the first deadline from after it (as the entry's creation did) pushed the
   * step-down past the moment another node could adopt.
   */
  it('counts the first deadline from the start of the acquire', async () => {
    const never = () => new Promise<never>(() => {})
    const manager = managerWith(never, never, 600)
    const sessionId = await simulatorSession()
    const before = Date.now()
    await manager.start(org.orgId, sessionId)
    while (manager.isRunning(sessionId) && Date.now() - before < 4000) await sleep(20)
    expect(manager.isRunning(sessionId)).toBe(false)
    expect(Date.now() - before).toBeLessThan(2000)
  }, 15_000)

  it('keeps the session while renewals succeed', async () => {
    const manager = managerWith(
      async () => true,
      async () => {},
    )
    const sessionId = await simulatorSession()
    await manager.start(org.orgId, sessionId)
    await sleep(2500)
    expect(manager.isRunning(sessionId)).toBe(true)
    await manager.stop(org.orgId, sessionId)
  }, 15_000)
})

describe.skipIf(!hasInfra)('commands from another replica', () => {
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

  /** Defence in depth: the owner checks the org the command names, for every command. */
  it('run only for the org that owns the session', async () => {
    let handler: ((request: Record<string, unknown>) => Promise<unknown>) | undefined
    const manager = new SessionManager({
      db: app.db,
      logger: quiet,
      nodeId: 'awah-test',
      encryptionKey: Buffer.from(app.env.ENCRYPTION_KEY, 'base64'),
      engineLogLevel: 'silent',
      lease: {
        ttl: 60_000,
        acquire: async () => true,
        renew: async () => true,
        release: async () => {},
        owner: async () => 'awah-test',
        owners: async () => new Map(),
      } as unknown as SessionLease,
      qrCache: {
        publish: async () => {},
        clear: async () => {},
        read: async () => null,
      } as unknown as QrCache,
      commands: {
        claim: async (_id: string, h: typeof handler) => {
          handler = h
        },
        unclaim: async () => {},
      } as unknown as CommandBus,
    })
    const [row] = await app.db
      .insert(schema.sessions)
      .values({ orgId: org.orgId, name: `sim-${randomUUID().slice(0, 8)}`, engine: 'simulator' })
      .returning({ id: schema.sessions.id })
    const sessionId = row?.id as string
    await manager.start(org.orgId, sessionId)

    const command = (orgId: string) =>
      handler?.({
        id: randomUUID(),
        sessionId,
        orgId,
        command: 'engine',
        payload: { op: 'resolvePhone', jid: '5511999999999@s.whatsapp.net' },
      })
    await expect(command(randomUUID())).rejects.toThrow('not found')
    await expect(command(org.orgId)).resolves.toBeDefined()
    await manager.stop(org.orgId, sessionId)
  })
})

describe.skipIf(!hasInfra)('ownership renewal with the default timings', () => {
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

  /**
   * TTL 15 s, renewal every 5 s: a healthy session must ride through several
   * renewals. A deadline margin of two renewal intervals once dropped it at
   * the first tick.
   */
  it('keeps a healthy session across renewals', async () => {
    const manager = new SessionManager({
      db: app.db,
      logger: quiet,
      nodeId: 'awah-test',
      encryptionKey: Buffer.from(app.env.ENCRYPTION_KEY, 'base64'),
      engineLogLevel: 'silent',
      lease: {
        ttl: 1500,
        acquire: async () => true,
        renew: async () => true,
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
      // Same proportion as the defaults (15000 / 5000).
      leaseRenewMs: 500,
    })
    const [row] = await app.db
      .insert(schema.sessions)
      .values({ orgId: org.orgId, name: `sim-${randomUUID().slice(0, 8)}`, engine: 'simulator' })
      .returning({ id: schema.sessions.id })
    const sessionId = row?.id as string
    await manager.start(org.orgId, sessionId)
    await sleep(3200)
    expect(manager.isRunning(sessionId)).toBe(true)
    await manager.stop(org.orgId, sessionId)
  }, 15_000)
})
