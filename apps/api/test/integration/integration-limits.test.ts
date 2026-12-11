import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app'
import { loadEnv } from '../../src/env'
import { saveIntegration, typebotConfigSchema } from '../../src/integrations/config'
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
})
