import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { eq, schema } from '@awah/db'
import type { FastifyInstance } from 'fastify'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../../src/app'
import { loadEnv } from '../../src/env'
import { httpConfigSchema, saveIntegration } from '../../src/integrations/config'
import { IntegrationDispatcher } from '../../src/integrations/dispatcher'
import { parseAllowlist } from '../../src/lib/net-guard'
import { WebhookDispatcher } from '../../src/webhooks/dispatcher'
import { createSession, type SeededOrg, seedOrg } from './helpers'

const hasInfra = Boolean(process.env.DATABASE_URL && process.env.REDIS_URL)

const quiet = { info: () => {}, warn: () => {}, error: () => {} }

/**
 * The guard at the moment of use, not only when the URL was saved.
 *
 * Each case stubs the platform `fetch` and records every address it is asked
 * for. The assertion that matters is the list of requests: an internal address
 * must never appear in it, whatever the stored URL or the redirect said.
 */
describe.skipIf(!hasInfra)('outbound requests check their destination when they happen', () => {
  let app: FastifyInstance
  let org: SeededOrg
  let sessionId: string
  let requested: string[]

  function stubNetwork(answer: (url: string) => Response) {
    requested = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL) => {
        requested.push(String(url))
        return answer(String(url))
      }),
    )
  }

  beforeAll(async () => {
    app = await buildApp({ ...loadEnv(), ALLOW_PRIVATE_INTEGRATION_TARGETS: false })
    await app.ready()
    org = await seedOrg(app.db, { role: 'admin' })
    sessionId = await createSession(app.db, org.orgId)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  afterAll(async () => {
    await org.cleanup()
    await app.close()
  })

  it('Chatwoot inbox creation sends nothing to an internal address', async () => {
    stubNetwork(() => new Response('{}'))

    const response = await app.inject({
      method: 'PUT',
      url: `/v1/sessions/${sessionId}/integrations/chatwoot`,
      headers: { authorization: `Bearer ${org.token}` },
      payload: {
        baseUrl: 'http://10.0.0.7:3000',
        accountId: 1,
        apiAccessToken: 'token-que-nao-pode-vazar',
        createInbox: 'WhatsApp',
      },
    })

    expect(response.statusCode).toBe(400)
    expect(requested).toEqual([])
  })

  it('an integration saved before the check, now internal, is refused at delivery', async () => {
    stubNetwork(() => new Response('{"reply":"dados internos"}'))

    const integration = await saveIntegration(
      app.db,
      Buffer.from(app.env.ENCRYPTION_KEY, 'base64'),
      {
        orgId: org.orgId,
        sessionId,
        kind: 'http',
        config: httpConfigSchema.parse({ url: 'http://127.0.0.1:2900/v1/auth/bootstrap' }),
      },
    )

    const dispatcher = new IntegrationDispatcher({
      db: app.db,
      encryptionKey: Buffer.from(app.env.ENCRYPTION_KEY, 'base64'),
      logger: quiet,
      maxAttempts: 3,
      targets: {},
    })
    await dispatcher.onReceive({
      orgId: org.orgId,
      sessionId,
      chatId: '5511988887777@s.whatsapp.net',
      engineMessageId: 'wamid.guard-1',
      body: 'oi',
      fromJid: '5511988887777@s.whatsapp.net',
      occurredAt: new Date(),
    })

    expect(requested).toEqual([])
    const [row] = await app.db
      .select({ lastError: schema.integrations.lastError })
      .from(schema.integrations)
      .where(eq(schema.integrations.id, integration.id))
    expect(row?.lastError).toContain('inside this server')

    await app.db.delete(schema.integrations).where(eq(schema.integrations.id, integration.id))
  })

  it('a webhook whose receiver redirects inward goes dead without the inward request', async () => {
    // An allowlisted receiver on loopback, so the real pinned connection runs.
    const seen: string[] = []
    const server = createServer((request, response) => {
      seen.push(request.url ?? '')
      response.writeHead(307, { location: `http://inner.test:${port}/internal` }).end()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as AddressInfo).port

    const [hook] = await app.db
      .insert(schema.webhooks)
      .values({
        orgId: org.orgId,
        url: `http://hooks.test:${port}/awah`,
        secret: 's'.repeat(32),
        events: ['*'],
      })
      .returning({ id: schema.webhooks.id })
    if (!hook) throw new Error('failed to create the webhook')
    const [delivery] = await app.db
      .insert(schema.webhookDeliveries)
      .values({ orgId: org.orgId, webhookId: hook.id, eventType: 'session.status', payload: {} })
      .returning({ id: schema.webhookDeliveries.id })
    if (!delivery) throw new Error('failed to queue the delivery')

    const dispatcher = new WebhookDispatcher({
      db: app.db,
      encryptionKey: Buffer.from(app.env.ENCRYPTION_KEY, 'base64'),
      logger: quiet,
      intervalMs: 10,
      batchSize: 50,
      requestTimeoutMs: 2000,
      maxAttempts: 3,
      targets: { allowlist: parseAllowlist(`hooks.test:${port}`) },
      // Both names land on loopback; only the first one is allowlisted.
      resolve: async () => ['127.0.0.1'],
    })
    dispatcher.start()
    let row: { status: string; lastError: string | null } | undefined
    for (let i = 0; i < 150 && row?.status !== 'dead'; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20))
      ;[row] = await app.db
        .select({
          status: schema.webhookDeliveries.status,
          lastError: schema.webhookDeliveries.lastError,
        })
        .from(schema.webhookDeliveries)
        .where(eq(schema.webhookDeliveries.id, delivery.id))
    }
    await dispatcher.stop()
    await new Promise((resolve) => server.close(resolve))

    expect(row?.status).toBe('dead')
    // The receiver was called; the address it pointed at was not.
    expect(seen.filter((url) => url === '/awah').length).toBeGreaterThan(0)
    expect(seen).not.toContain('/internal')
    // The refusal names the host, never the address it resolved to.
    expect(row?.lastError).toContain('inner.test')
    expect(row?.lastError).not.toContain('127.0.0.1')
  })
})
