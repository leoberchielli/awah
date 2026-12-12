import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app'
import { loadEnv } from '../../src/env'
import {
  httpConfigSchema,
  saveIntegration,
  typebotConfigSchema,
} from '../../src/integrations/config'
import { IntegrationDispatcher } from '../../src/integrations/dispatcher'
import { parseAllowlist } from '../../src/lib/net-guard'
import { createSession, type SeededOrg, seedOrg } from './helpers'

const hasInfra = Boolean(process.env.DATABASE_URL && process.env.REDIS_URL)
const quiet = { info: () => {}, warn: () => {}, error: () => {} }
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * The retest's case: every incoming message started its own call to the
 * integrations, with no ceiling. Three hundred messages to a Typebot that
 * sends a megabyte and then stalls grew memory by ~690 MB and stalled the
 * event loop for ~700 ms.
 */
describe.skipIf(!hasInfra)('integration calls under a burst of incoming messages', () => {
  let app: FastifyInstance
  let attacker: SeededOrg
  let victim: SeededOrg

  beforeAll(async () => {
    app = await buildApp(loadEnv())
    await app.ready()
    attacker = await seedOrg(app.db)
    victim = await seedOrg(app.db)
  })

  afterAll(async () => {
    await attacker?.cleanup()
    await victim?.cleanup()
    await app?.close()
  })

  it('stay bounded in memory and loop time, and another tenant is still served', async () => {
    const stalling = createServer((request, response) => {
      request.resume()
      response.writeHead(200, { 'content-type': 'application/json' })
      response.write(Buffer.alloc(1_000_000, 0x20))
    })
    await new Promise<void>((resolve) => stalling.listen(0, '127.0.0.1', resolve))
    const stallingPort = (stalling.address() as AddressInfo).port
    let victimServedAt = 0
    const honest = createServer((request, response) => {
      request.resume()
      victimServedAt ||= Date.now()
      response.end(JSON.stringify({ sessionId: 'tb-1', messages: [] }))
    })
    await new Promise<void>((resolve) => honest.listen(0, '127.0.0.1', resolve))
    const honestPort = (honest.address() as AddressInfo).port

    const key = Buffer.from(app.env.ENCRYPTION_KEY, 'base64')
    const attackerSession = await createSession(app.db, attacker.orgId)
    const victimSession = await createSession(app.db, victim.orgId)
    await saveIntegration(app.db, key, {
      orgId: attacker.orgId,
      sessionId: attackerSession,
      kind: 'typebot',
      config: typebotConfigSchema.parse({
        baseUrl: `http://stall.test:${stallingPort}`,
        typebotId: 'flow',
      }),
    })
    await saveIntegration(app.db, key, {
      orgId: victim.orgId,
      sessionId: victimSession,
      kind: 'typebot',
      config: typebotConfigSchema.parse({
        baseUrl: `http://honest.test:${honestPort}`,
        typebotId: 'flow',
      }),
    })

    const dispatcher = new IntegrationDispatcher({
      db: app.db,
      encryptionKey: key,
      logger: quiet,
      maxAttempts: 1,
      targets: {
        allowlist: parseAllowlist(`stall.test:${stallingPort},honest.test:${honestPort}`),
        resolve: async () => ['127.0.0.1'],
      },
      limits: { callTimeoutMs: 4000 },
    })

    const lag = monitorEventLoopDelay({ resolution: 10 })
    const before = process.memoryUsage()
    let peak = 0
    const sampler = setInterval(() => {
      const now = process.memoryUsage()
      peak = Math.max(peak, now.arrayBuffers + now.heapUsed - before.arrayBuffers - before.heapUsed)
    }, 25)
    lag.enable()

    const burst = Array.from({ length: 300 }, (_, i) =>
      dispatcher.onReceive({
        orgId: attacker.orgId,
        sessionId: attackerSession,
        chatId: `5511900${String(i).padStart(6, '0')}@s.whatsapp.net`,
        engineMessageId: `M${i}`,
        body: 'oi',
        fromJid: null,
        occurredAt: new Date(),
      }),
    )
    await sleep(1000)
    const victimAt = Date.now()
    const served = dispatcher.onReceive({
      orgId: victim.orgId,
      sessionId: victimSession,
      chatId: '5511988887777@s.whatsapp.net',
      engineMessageId: 'V1',
      body: 'oi',
      fromJid: null,
      occurredAt: new Date(),
    })
    await sleep(2000)
    lag.disable()
    clearInterval(sampler)

    stalling.closeAllConnections()
    stalling.close()
    await Promise.allSettled([...burst, served])
    honest.closeAllConnections()
    honest.close()

    expect(victimServedAt).toBeGreaterThan(0)
    expect(victimServedAt - victimAt).toBeLessThan(2000)
    expect(peak).toBeLessThan(100 * 1024 * 1024)
    expect(lag.max / 1e6).toBeLessThan(200)
  }, 60_000)

  /** An organization with an HTTP integration pointing at `url`, and its session. */
  async function withHttp(url: string, key: Buffer) {
    const org = await seedOrg(app.db)
    extra.push(org)
    const sessionId = await createSession(app.db, org.orgId)
    await saveIntegration(app.db, key, {
      orgId: org.orgId,
      sessionId,
      kind: 'http',
      config: httpConfigSchema.parse({ url }),
    })
    return { orgId: org.orgId, sessionId }
  }
  const extra: SeededOrg[] = []
  afterAll(async () => {
    for (const org of extra) await org.cleanup()
  })

  const inbound = (target: { orgId: string; sessionId: string }, i: number) => ({
    orgId: target.orgId,
    sessionId: target.sessionId,
    chatId: `5511977${String(i).padStart(6, '0')}@s.whatsapp.net`,
    engineMessageId: `R${i}-${Math.random()}`,
    body: 'oi',
    fromJid: null,
    occurredAt: new Date(),
  })

  /**
   * The retest's case: one FIFO for every organization gave the turn an
   * organization released back to that same organization, so four tenants
   * with hanging receivers kept a fifth waiting for minutes.
   */
  it('four tenants with hanging receivers do not keep a fifth waiting', async () => {
    const hanging = createServer((request) => request.resume())
    await new Promise<void>((resolve) => hanging.listen(0, '127.0.0.1', resolve))
    const hangingPort = (hanging.address() as AddressInfo).port
    let servedAt = 0
    const honest = createServer((request, response) => {
      request.resume()
      servedAt ||= Date.now()
      response.end('{}')
    })
    await new Promise<void>((resolve) => honest.listen(0, '127.0.0.1', resolve))
    const honestPort = (honest.address() as AddressInfo).port
    const key = Buffer.from(app.env.ENCRYPTION_KEY, 'base64')

    const attackers = []
    for (let i = 0; i < 4; i++)
      attackers.push(await withHttp(`http://hang.test:${hangingPort}/h`, key))
    const victim = await withHttp(`http://ok.test:${honestPort}/v`, key)
    const dispatcher = new IntegrationDispatcher({
      db: app.db,
      encryptionKey: key,
      logger: quiet,
      maxAttempts: 1,
      targets: {
        allowlist: parseAllowlist(`hang.test:${hangingPort},ok.test:${honestPort}`),
        resolve: async () => ['127.0.0.1'],
      },
      limits: { callTimeoutMs: 4000 },
    })

    const burst = attackers.flatMap((target) =>
      Array.from({ length: 108 }, (_, i) => dispatcher.onReceive(inbound(target, i))),
    )
    await sleep(800)
    const asked = Date.now()
    const served = dispatcher.onReceive(inbound(victim, 1))
    await sleep(1500)
    hanging.closeAllConnections()
    hanging.close()
    await Promise.allSettled([...burst, served])
    honest.close()

    expect(servedAt).toBeGreaterThan(0)
    expect(servedAt - asked).toBeLessThan(1000)
  }, 120_000)

  /**
   * The turn is held for a call, not for the retries: three attempts with
   * backoff used to keep it for ~30 s, so the organization's next message waited.
   */
  it('a retry waits without holding the turn', async () => {
    const calls: Array<{ path: string; at: number }> = []
    const flaky = createServer((request, response) => {
      request.resume()
      calls.push({ path: request.url ?? '', at: Date.now() })
      response.statusCode = request.url === '/first' ? 503 : 200
      response.end('{}')
    })
    await new Promise<void>((resolve) => flaky.listen(0, '127.0.0.1', resolve))
    const port = (flaky.address() as AddressInfo).port
    const key = Buffer.from(app.env.ENCRYPTION_KEY, 'base64')
    const first = await withHttp(`http://flaky.test:${port}/first`, key)
    const org = first.orgId
    const secondSession = await createSession(app.db, org)
    await saveIntegration(app.db, key, {
      orgId: org,
      sessionId: secondSession,
      kind: 'http',
      config: httpConfigSchema.parse({ url: `http://flaky.test:${port}/second` }),
    })
    const dispatcher = new IntegrationDispatcher({
      db: app.db,
      encryptionKey: key,
      logger: quiet,
      maxAttempts: 1,
      targets: {
        allowlist: parseAllowlist(`flaky.test:${port}`),
        resolve: async () => ['127.0.0.1'],
      },
      // One turn for the organization: whoever holds it blocks the other.
      limits: { maxInFlight: 2, maxInFlightPerOrg: 1, reserveShare: 0 },
    })

    const failing = dispatcher.onReceive(inbound(first, 1))
    await sleep(100)
    const other = dispatcher.onReceive(inbound({ orgId: org, sessionId: secondSession }, 2))
    await Promise.allSettled([failing, other])
    flaky.close()

    const firstCalls = calls.filter((c) => c.path === '/first').map((c) => c.at)
    const second = calls.find((c) => c.path === '/second')?.at ?? Number.POSITIVE_INFINITY
    expect(firstCalls.length).toBe(3)
    // The other message went out during the first one's backoff, not after its last attempt.
    expect(second).toBeLessThan(firstCalls[2] as number)
  }, 60_000)

  /**
   * The wait queue's ceiling had no room kept for anyone: tenants that filled
   * it made every other tenant's forward be dropped, not delayed.
   */
  it('a full wait queue still admits a tenant with nothing in it', async () => {
    const hanging = createServer((request) => request.resume())
    await new Promise<void>((resolve) => hanging.listen(0, '127.0.0.1', resolve))
    const hangingPort = (hanging.address() as AddressInfo).port
    let servedAt = 0
    const honest = createServer((request, response) => {
      request.resume()
      servedAt ||= Date.now()
      response.end('{}')
    })
    await new Promise<void>((resolve) => honest.listen(0, '127.0.0.1', resolve))
    const honestPort = (honest.address() as AddressInfo).port
    const key = Buffer.from(app.env.ENCRYPTION_KEY, 'base64')

    const attackers = []
    for (let i = 0; i < 5; i++)
      attackers.push(await withHttp(`http://hang.test:${hangingPort}/h`, key))
    const victim = await withHttp(`http://ok.test:${honestPort}/v`, key)
    const dispatcher = new IntegrationDispatcher({
      db: app.db,
      encryptionKey: key,
      logger: quiet,
      maxAttempts: 1,
      targets: {
        allowlist: parseAllowlist(`hang.test:${hangingPort},ok.test:${honestPort}`),
        resolve: async () => ['127.0.0.1'],
      },
      // Turns to spare (the attackers fill 10 of 16): what is tested is the queue.
      limits: {
        maxInFlight: 16,
        maxInFlightPerOrg: 2,
        maxQueued: 40,
        maxQueuedPerOrg: 10,
        callTimeoutMs: 4000,
      },
    })

    // Five tenants: 2 calls each in flight and 10 waiting would be 50; the queue holds 40.
    const burst = attackers.flatMap((target) =>
      Array.from({ length: 12 }, (_, i) => dispatcher.onReceive(inbound(target, i))),
    )
    await sleep(800)
    const asked = Date.now()
    const served = dispatcher.onReceive(inbound(victim, 1))
    await sleep(1500)
    hanging.closeAllConnections()
    hanging.close()
    await Promise.allSettled([...burst, served])
    honest.close()

    expect(servedAt).toBeGreaterThan(0)
    expect(servedAt - asked).toBeLessThan(1000)
  }, 120_000)
})
