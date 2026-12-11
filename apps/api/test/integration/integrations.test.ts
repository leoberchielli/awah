import { randomUUID } from 'node:crypto'
import { and, eq, schema } from '@awah/db'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../../src/app'
import { loadEnv } from '../../src/env'
import { ChatwootClient } from '../../src/integrations/chatwoot/client'
import { chatwootConfigSchema, saveIntegration } from '../../src/integrations/config'
import { IntegrationDispatcher } from '../../src/integrations/dispatcher'
import { findLink } from '../../src/integrations/links'
import { type SeededOrg, seedOrg } from './helpers'

/** Every test host resolves to a public address, so the outbound guard lets it through. */
const publicDns = async () => ['93.184.216.34']

const hasInfra = Boolean(process.env.DATABASE_URL && process.env.REDIS_URL)

const CHAT_ID = '5511988887777@s.whatsapp.net'
const TOKEN = 'w'.repeat(32)

describe.skipIf(!hasInfra)('integrations with external tools', () => {
  let app: FastifyInstance
  let org: SeededOrg
  let sessionId: string
  let integrationId: string
  let encryptionKey: Buffer

  /** Records everything the connector tried to say to Chatwoot. */
  let calls: Array<{ url: string; method: string; body: unknown }>

  function chatwootFetch(): typeof fetch {
    return vi.fn(async (url: string | URL, init?: RequestInit) => {
      const address = String(url)
      calls.push({
        url: address,
        method: init?.method ?? 'GET',
        body: init?.body ? JSON.parse(String(init.body)) : null,
      })

      if (address.includes('/contacts/search')) {
        return new Response(
          JSON.stringify({
            payload: [{ id: 42, contact_inboxes: [{ source_id: 'src-42', inbox: { id: 7 } }] }],
          }),
          { status: 200 },
        )
      }

      if (address.endsWith('/conversations')) {
        return new Response(JSON.stringify({ id: 555 }), { status: 200 })
      }

      return new Response(JSON.stringify({ id: 999 }), { status: 200 })
    }) as unknown as typeof fetch
  }

  function dispatcher(fetchImpl = chatwootFetch()): IntegrationDispatcher {
    return new IntegrationDispatcher({
      db: app.db,
      encryptionKey,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      maxAttempts: 5,
      allowPrivateTargets: false,
      chatwootFactory: (config) =>
        new ChatwootClient(config, { fetch: fetchImpl, resolve: publicDns }),
    })
  }

  async function receive(body: string, engineMessageId = `wamid.${randomUUID()}`) {
    await dispatcher().onReceive({
      orgId: org.orgId,
      sessionId,
      chatId: CHAT_ID,
      engineMessageId,
      body,
      fromJid: CHAT_ID,
      occurredAt: new Date(),
    })
    return engineMessageId
  }

  async function queue() {
    return app.db
      .select({
        chatId: schema.outboxMessages.chatId,
        clientMessageId: schema.outboxMessages.clientMessageId,
        payload: schema.outboxMessages.payload,
      })
      .from(schema.outboxMessages)
      .where(eq(schema.outboxMessages.sessionId, sessionId))
  }

  beforeAll(async () => {
    app = await buildApp(loadEnv())
    await app.ready()
    encryptionKey = Buffer.from(app.env.ENCRYPTION_KEY, 'base64')
    org = await seedOrg(app.db)

    const [row] = await app.db
      .insert(schema.sessions)
      .values({ orgId: org.orgId, name: `integra-${randomUUID().slice(0, 8)}`, engine: 'baileys' })
      .returning({ id: schema.sessions.id })
    if (!row) throw new Error('failed to create the session')
    sessionId = row.id

    const integration = await saveIntegration(app.db, encryptionKey, {
      orgId: org.orgId,
      sessionId,
      kind: 'chatwoot',
      config: chatwootConfigSchema.parse({
        baseUrl: 'https://chat.example.com',
        accountId: 1,
        inboxId: 7,
        apiAccessToken: 'token-de-acesso-do-agente',
        webhookToken: TOKEN,
      }),
    })
    integrationId = integration.id
  })

  beforeEach(() => {
    calls = []
  })

  afterAll(async () => {
    await org?.cleanup()
    await app?.close()
  })

  describe('from WhatsApp to Chatwoot', () => {
    it('opens the conversation once and reuses it on the following ones', async () => {
      await receive('first message')

      const link = await findLink(app.db, integrationId, CHAT_ID)
      expect(link?.externalConversationId).toBe('555')
      expect(link?.externalContactId).toBe('42')

      const conversationsCreated = calls.filter((c) => c.url.endsWith('/conversations')).length
      expect(conversationsCreated).toBe(1)

      calls = []
      await receive('second message')

      /**
       * Reopening the conversation on every message would create a new Chatwoot
       * thread per inbound message — the operator would see one conversation
       * chopped into dozens of pieces.
       */
      expect(calls.filter((c) => c.url.endsWith('/conversations'))).toHaveLength(0)
      expect(calls.some((c) => c.url.includes('/messages'))).toBe(true)
    })

    it('carries the WhatsApp id as source_id', async () => {
      const id = await receive('com rastro')

      const message = calls.find((c) => c.url.includes('/messages'))
      expect((message?.body as { source_id?: string })?.source_id).toBe(id)
      expect((message?.body as { message_type?: string })?.message_type).toBe('incoming')
    })

    it('ignores a message with no text', async () => {
      await receive('')
      expect(calls).toHaveLength(0)
    })

    /**
     * Chatwoot being down must not take the event handling with it — at the
     * limit, it would drop the WhatsApp connection over a third-party tool.
     */
    it('swallows the failure and records the error on the integration', async () => {
      const broken = vi.fn(
        async () => new Response(JSON.stringify({ message: 'fora do ar' }), { status: 503 }),
      ) as unknown as typeof fetch

      await expect(
        dispatcher(broken).onReceive({
          orgId: org.orgId,
          sessionId,
          chatId: `5511900000000@s.whatsapp.net`,
          engineMessageId: `wamid.${randomUUID()}`,
          body: 'vai falhar',
          fromJid: null,
          occurredAt: new Date(),
        }),
      ).resolves.toBeUndefined()

      const [row] = await app.db
        .select({ lastError: schema.integrations.lastError })
        .from(schema.integrations)
        .where(eq(schema.integrations.id, integrationId))
        .limit(1)

      expect(row?.lastError).toMatch(/503/)
    })
  })

  describe('from Chatwoot to WhatsApp', () => {
    const webhook = (payload: unknown) =>
      app.inject({
        method: 'POST',
        url: `/webhooks/chatwoot/${integrationId}/${TOKEN}`,
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify(payload),
      })

    const agentReply = (id: number, content = 'agent reply') => ({
      event: 'message_created',
      id,
      content,
      message_type: 'outgoing',
      private: false,
      account: { id: 1 },
      inbox: { id: 7 },
      conversation: { id: 555 },
    })

    beforeAll(async () => {
      // Makes sure the link for conversation 555 exists before this batch runs.
      await receive('abre a conversa')
    })

    it('refuses the wrong token', async () => {
      const response = await app.inject({
        method: 'POST',
        url: `/webhooks/chatwoot/${integrationId}/${'x'.repeat(32)}`,
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify(agentReply(1)),
      })

      expect(response.statusCode).toBe(403)
    })

    it('refuses an event from another Chatwoot account', async () => {
      const response = await webhook({ ...agentReply(2), account: { id: 99 } })
      expect(response.statusCode).toBe(403)
    })

    it('queues the agent reply', async () => {
      const before = (await queue()).length
      expect((await webhook(agentReply(1001))).statusCode).toBe(200)

      const after = await wait(async () => {
        const rows = await queue()
        return rows.length > before ? rows : null
      })

      const newRow = after?.find((l) => l.clientMessageId === `chatwoot:${integrationId}:1001`)
      expect(newRow?.chatId).toBe(CHAT_ID)
      expect((newRow?.payload as { text?: string })?.text).toBe('agent reply')
    })

    /**
     * The bug this test prevents: Chatwoot redelivers when it does not get a
     * 200 in time, and with no idempotency key the customer gets the same reply
     * twice.
     */
    it('redelivery of the same event does not duplicate the message', async () => {
      await webhook(agentReply(2002))
      await webhook(agentReply(2002))
      await webhook(agentReply(2002))

      const duplicates = await wait(async () => {
        const rows = (await queue()).filter(
          (l) => l.clientMessageId === `chatwoot:${integrationId}:2002`,
        )
        return rows.length > 0 ? rows : null
      })

      expect(duplicates).toHaveLength(1)
    })

    /**
     * The echo loop: a message born on WhatsApp, created by us in Chatwoot, and
     * about to go back out to WhatsApp again. `source_id` is what cuts it.
     */
    it('does not send back to WhatsApp the message that came from there', async () => {
      const before = (await queue()).length

      await webhook({
        ...agentReply(3003),
        message_type: 'incoming',
        source_id: 'wamid.QUEVEIODOWHATSAPP',
      })
      await webhook({ ...agentReply(3004), source_id: 'wamid.OTHER' })

      await new Promise((r) => setTimeout(r, 400))
      expect((await queue()).length).toBe(before)
    })

    it('does not send an internal note to the customer', async () => {
      const before = (await queue()).length
      await webhook({ ...agentReply(4004), private: true })

      await new Promise((r) => setTimeout(r, 400))
      expect((await queue()).length).toBe(before)
    })

    it('ignores an event that is not a message creation', async () => {
      const before = (await queue()).length
      await webhook({ ...agentReply(5005), event: 'conversation_status_changed' })

      await new Promise((r) => setTimeout(r, 400))
      expect((await queue()).length).toBe(before)
    })

    it('ignores an empty reply', async () => {
      const before = (await queue()).length
      await webhook(agentReply(6006, '   '))

      await new Promise((r) => setTimeout(r, 400))
      expect((await queue()).length).toBe(before)
    })
  })

  describe('isolation between organizations', () => {
    it('does not list an integration from another org', async () => {
      const other = await seedOrg(app.db)

      try {
        const response = await app.inject({
          method: 'GET',
          url: '/v1/integrations',
          headers: { authorization: `Bearer ${other.token}` },
        })

        expect(response.statusCode).toBe(200)
        expect(response.json().integrations).toHaveLength(0)
      } finally {
        await other.cleanup()
      }
    })

    it('does not return the credentials on read', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/v1/integrations',
        headers: { authorization: `Bearer ${org.token}` },
      })

      expect(response.body).not.toContain('token-de-acesso-do-agente')
      expect(response.body).not.toContain(TOKEN)
    })
  })

  it('one integration of each kind per session', async () => {
    const config = chatwootConfigSchema.parse({
      baseUrl: 'https://other.example.com',
      accountId: 2,
      inboxId: 9,
      apiAccessToken: 'another-access-token',
      webhookToken: 'z'.repeat(32),
    })

    // The second PUT replaces instead of duplicating: two of the same kind on
    // the same session would show the operator every conversation twice.
    await saveIntegration(app.db, encryptionKey, {
      orgId: org.orgId,
      sessionId,
      kind: 'chatwoot',
      config,
    })

    const rows = await app.db
      .select({ id: schema.integrations.id })
      .from(schema.integrations)
      .where(
        and(eq(schema.integrations.sessionId, sessionId), eq(schema.integrations.kind, 'chatwoot')),
      )

    expect(rows).toHaveLength(1)
    expect(rows[0]?.id).toBe(integrationId)
  })
})

async function wait<T>(query: () => Promise<T | null>, attempts = 40): Promise<T | null> {
  for (let i = 0; i < attempts; i++) {
    const result = await query()
    if (result) return result
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return null
}
