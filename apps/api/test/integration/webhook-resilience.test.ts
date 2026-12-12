import { createServer as createHttpServer } from 'node:http'
import { type AddressInfo, createServer as createTcpServer, type Server } from 'node:net'
import { inArray, schema } from '@awah/db'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app'
import { loadEnv } from '../../src/env'
import { parseAllowlist } from '../../src/lib/net-guard'
import { WebhookDispatcher } from '../../src/webhooks/dispatcher'
import { type SeededOrg, seedOrg } from './helpers'

const hasInfra = Boolean(process.env.DATABASE_URL && process.env.REDIS_URL)
const quiet = { info: () => {}, warn: () => {}, error: () => {} }
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * A receiver is chosen by a tenant, so what it answers must never stop the
 * dispatcher for everyone else, nor hold sockets the gateway never gets back.
 */
describe.skipIf(!hasInfra)('webhook delivery against hostile receivers', () => {
  let app: FastifyInstance
  let org: SeededOrg

  beforeAll(async () => {
    // The app's own dispatcher would compete for these rows with real DNS; keep it idle.
    app = await buildApp(loadEnv({ ...process.env, WEBHOOK_POLL_MS: '60000' }))
    await app.ready()
    org = await seedOrg(app.db)
  })

  afterAll(async () => {
    await org?.cleanup()
    await app?.close()
  })

  async function queue(url: string, count = 1, orgId = org.orgId) {
    const [hook] = await app.db
      .insert(schema.webhooks)
      .values({ orgId, url, secret: 's'.repeat(32), events: ['*'] })
      .returning({ id: schema.webhooks.id })
    const rows = await app.db
      .insert(schema.webhookDeliveries)
      .values(
        Array.from({ length: count }, () => ({
          orgId,
          webhookId: hook?.id as string,
          eventType: 'session.status',
          payload: {},
        })),
      )
      .returning({ id: schema.webhookDeliveries.id })
    return rows.map((r) => r.id)
  }

  async function statuses(ids: string[]) {
    const rows = await app.db
      .select({ status: schema.webhookDeliveries.status })
      .from(schema.webhookDeliveries)
      .where(inArray(schema.webhookDeliveries.id, ids))
    return rows.map((r) => r.status)
  }

  function dispatcher(allowlist: string, requestTimeoutMs = 800) {
    return new WebhookDispatcher({
      db: app.db,
      encryptionKey: Buffer.from(app.env.ENCRYPTION_KEY, 'base64'),
      logger: quiet,
      intervalMs: 20,
      batchSize: 50,
      requestTimeoutMs,
      maxAttempts: 3,
      targets: { allowlist: parseAllowlist(allowlist) },
      resolve: async () => ['127.0.0.1'],
    })
  }

  /**
   * A 101 Upgrade left the request pending past the timeout, which froze the
   * dispatcher's cycle: every other tenant's delivery waited behind it.
   */
  it('a receiver that upgrades the connection does not freeze the others', async () => {
    const hostile: Server = createTcpServer((socket) => {
      socket.on('error', () => {})
      socket.once('data', () =>
        socket.write(
          'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n',
        ),
      )
    })
    await new Promise<void>((resolve) => hostile.listen(0, '127.0.0.1', resolve))
    const hostilePort = (hostile.address() as AddressInfo).port

    const honest = createHttpServer((_request, response) => response.end('ok'))
    await new Promise<void>((resolve) => honest.listen(0, '127.0.0.1', resolve))
    const honestPort = (honest.address() as AddressInfo).port

    const stuck = await queue(`http://hostile.test:${hostilePort}/hook`)
    const fine = await queue(`http://honest.test:${honestPort}/hook`)

    const d = dispatcher(`hostile.test:${hostilePort},honest.test:${honestPort}`)
    // The hostile delivery is claimed first, in the same cycle as the honest one.
    d.start()
    let done = false
    for (let i = 0; i < 150 && !done; i++) {
      await sleep(20)
      done = (await statuses(fine)).every((s) => s === 'delivered')
    }
    // A second honest delivery queued after: it needs a later cycle to run.
    const later = await queue(`http://honest.test:${honestPort}/later`)
    for (let i = 0; i < 150; i++) {
      await sleep(20)
      if ((await statuses(later)).every((s) => s === 'delivered')) break
    }
    await d.stop()
    hostile.close()
    honest.closeAllConnections()
    honest.close()

    expect(await statuses(fine)).toEqual(['delivered'])
    expect(await statuses(later)).toEqual(['delivered'])
    expect((await statuses(stuck))[0]).not.toBe('delivering')
  }, 20_000)

  /**
   * Retries came before fresh deliveries within an organization: a hook that
   * kept failing filled the organization's share and its healthy hook waited
   * 48 s behind 60 retries.
   */
  it("a failing hook's retries do not go before the same tenant's fresh delivery", async () => {
    const hanging: Server = createTcpServer((socket) => {
      socket.on('error', () => {})
    })
    await new Promise<void>((resolve) => hanging.listen(0, '127.0.0.1', resolve))
    const hangingPort = (hanging.address() as AddressInfo).port
    const honest = createHttpServer((_request, response) => response.end('ok'))
    await new Promise<void>((resolve) => honest.listen(0, '127.0.0.1', resolve))
    const honestPort = (honest.address() as AddressInfo).port
    const tenant = await seedOrg(app.db)
    try {
      const retries = await queue(`http://slow.test:${hangingPort}/h`, 60, tenant.orgId)
      await app.db
        .update(schema.webhookDeliveries)
        .set({ status: 'retrying', attempts: 1 })
        .where(inArray(schema.webhookDeliveries.id, retries))
      const fresh = await queue(`http://fast.test:${honestPort}/ok`, 1, tenant.orgId)
      const d = dispatcher(`slow.test:${hangingPort},fast.test:${honestPort}`, 4000)
      const started = Date.now()
      d.start()
      let waited = Number.POSITIVE_INFINITY
      for (let i = 0; i < 150; i++) {
        if ((await statuses(fresh)).every((s) => s === 'delivered')) {
          waited = Date.now() - started
          break
        }
        await sleep(20)
      }
      hanging.close()
      await d.stop()
      honest.closeAllConnections()
      honest.close()
      expect(waited).toBeLessThan(1000)
    } finally {
      await tenant.cleanup()
    }
  }, 30_000)

  /** An unread 2xx body held its socket open: thirty deliveries, thirty sockets left behind. */
  it('gives every socket back once the deliveries are done', async () => {
    // Answers 200 and never finishes the body: only the client dropping it frees the socket.
    const receiver = createHttpServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/plain' })
      response.write('ok')
    })
    await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve))
    const port = (receiver.address() as AddressInfo).port

    const ids = await queue(`http://sink.test:${port}/hook`, 30)
    const d = dispatcher(`sink.test:${port}`)
    d.start()
    for (let i = 0; i < 200; i++) {
      await sleep(25)
      if ((await statuses(ids)).every((s) => s === 'delivered')) break
    }
    await d.stop()
    await sleep(300)

    // Sockets this process still holds to the receiver, counted on the client side.
    const handles = (
      process as unknown as { _getActiveHandles: () => unknown[] }
    )._getActiveHandles()
    const open = handles.filter(
      (h) =>
        (h as { remotePort?: number }).remotePort === port &&
        !(h as { destroyed?: boolean }).destroyed,
    ).length
    receiver.closeAllConnections()
    receiver.close()

    expect((await statuses(ids)).every((s) => s === 'delivered')).toBe(true)
    expect(open).toBe(0)
  }, 20_000)

  /**
   * One tenant with many receivers that hang until the timeout used to hold
   * every cycle, and the oldest-first claim gave it every slot: another
   * tenant's delivery waited out the whole timeout behind it.
   */
  it.each([
    { label: '1 tenant', attackers: 1, deliveries: 30, staggerMs: 0 },
    { label: '2 tenants', attackers: 2, deliveries: 30, staggerMs: 0 },
    { label: '3 tenants', attackers: 3, deliveries: 30, staggerMs: 0 },
    { label: '2 tenants arriving 1 s apart', attackers: 2, deliveries: 30, staggerMs: 1000 },
    { label: '25 tenants with 2 each', attackers: 25, deliveries: 2, staggerMs: 0 },
  ])(
    '$label: hanging receivers do not delay another tenant past a cycle',
    async ({ attackers, deliveries, staggerMs }) => {
      const hanging: Server = createTcpServer((socket) => {
        socket.on('error', () => {})
      })
      await new Promise<void>((resolve) => hanging.listen(0, '127.0.0.1', resolve))
      const hangingPort = (hanging.address() as AddressInfo).port
      const honest = createHttpServer((_request, response) => response.end('ok'))
      await new Promise<void>((resolve) => honest.listen(0, '127.0.0.1', resolve))
      const honestPort = (honest.address() as AddressInfo).port

      const victim = await seedOrg(app.db)
      const others = await Promise.all(Array.from({ length: attackers }, () => seedOrg(app.db)))
      try {
        const d = dispatcher(`slow.test:${hangingPort},fast.test:${honestPort}`, 4000)
        d.start()
        // Slow deliveries per attacking tenant, queued first; together more than a whole batch.
        for (const attacker of others) {
          await queue(`http://slow.test:${hangingPort}/h`, deliveries, attacker.orgId)
          if (staggerMs) await sleep(staggerMs)
        }
        await sleep(300)
        // The victim's delivery arrives while the slow ones are in flight.
        const started = Date.now()
        const mine = await queue(`http://fast.test:${honestPort}/victim`, 1, victim.orgId)
        let waited = 0
        for (let i = 0; i < 200; i++) {
          if ((await statuses(mine)).every((s) => s === 'delivered')) {
            waited = Date.now() - started
            break
          }
          await sleep(20)
        }
        hanging.close()
        await d.stop()
        honest.closeAllConnections()
        honest.close()

        expect(await statuses(mine)).toEqual(['delivered'])
        // A cycle is 20 ms here; the slow receivers hold their attempts for 4 s.
        expect(waited).toBeLessThan(1000)
      } finally {
        await victim.cleanup()
        for (const attacker of others) await attacker.cleanup()
      }
    },
    30_000,
  )
})

/** Each subscription is a delivery per event: one tenant cannot ask for an unbounded share. */
describe.skipIf(!hasInfra)('webhooks per organization', () => {
  let app: FastifyInstance
  let org: SeededOrg

  beforeAll(async () => {
    app = await buildApp(
      loadEnv({
        ...process.env,
        WEBHOOK_MAX_PER_ORG: '2',
        PRIVATE_TARGET_ALLOWLIST: 'hooks.test:8080',
      }),
    )
    await app.ready()
    org = await seedOrg(app.db)
  })

  afterAll(async () => {
    await org?.cleanup()
    await app?.close()
  })

  const create = (path: string) =>
    app.inject({
      method: 'POST',
      url: '/v1/webhooks',
      headers: { authorization: `Bearer ${org.token}` },
      payload: { url: `http://hooks.test:8080/${path}`, events: ['*'] },
    })

  it('refuses one past the limit, even when two arrive at once', async () => {
    expect((await create('a')).statusCode).toBe(201)
    const both = await Promise.all([create('b'), create('c')])
    expect(both.map((r) => r.statusCode).sort()).toEqual([201, 409])
    expect((await create('d')).statusCode).toBe(409)
  })
})
