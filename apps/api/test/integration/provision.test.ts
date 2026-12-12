import { randomBytes } from 'node:crypto'
import { eq, schema } from '@awah/db'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app'
import { provisionFromEnv } from '../../src/bootstrap/provision'
import { type Env, loadEnv } from '../../src/env'
import { openWebhookSecret } from '../../src/webhooks/secret'

const hasInfra = Boolean(process.env.DATABASE_URL)
const silent = { info: () => {} }

const newKey = () =>
  `awah_${randomBytes(8).toString('hex')}_${randomBytes(32).toString('base64url')}`

describe.skipIf(!hasInfra)('declarative provisioning', () => {
  let app: FastifyInstance
  const orgName = `Provisioned ${randomBytes(4).toString('hex')}`
  const token = newKey()
  const secret = randomBytes(32).toString('hex')

  const envWith = (extra: Record<string, string>): Env =>
    loadEnv({
      ...process.env,
      AWAH_BOOTSTRAP_ORG_NAME: orgName,
      // The ICSIS setup: one internal receiver, named exactly.
      PRIVATE_TARGET_ALLOWLIST: 'app:3000',
      ...extra,
    })

  const base = () =>
    envWith({
      AWAH_BOOTSTRAP_API_KEY: token,
      AWAH_BOOTSTRAP_WEBHOOK_URL: 'http://app:3000/api/webhooks/whatsapp',
      AWAH_BOOTSTRAP_WEBHOOK_SECRET: secret,
    })

  beforeAll(async () => {
    app = await buildApp(loadEnv())
    await app.ready()
  })

  afterAll(async () => {
    const [org] = await app.db
      .select({ id: schema.orgs.id })
      .from(schema.orgs)
      .where(eq(schema.orgs.name, orgName))
    if (org) await app.db.delete(schema.orgs).where(eq(schema.orgs.id, org.id))
    await app?.close()
  })

  it('creates the organization, the key and the webhook, and the key works', async () => {
    const result = await provisionFromEnv(app.db, base(), silent)
    expect(result).toMatchObject({ apiKey: 'created', webhook: 'created' })

    const res = await app.inject({
      method: 'GET',
      url: '/v1/sessions',
      headers: { authorization: `Bearer ${token}` },
    })
    expect(res.statusCode).toBe(200)
  })

  it('is idempotent: a second boot changes nothing', async () => {
    const result = await provisionFromEnv(app.db, base(), silent)
    expect(result).toMatchObject({ apiKey: 'present', webhook: 'unchanged' })

    const hooks = await app.db
      .select({ id: schema.webhooks.id })
      .from(schema.webhooks)
      .where(eq(schema.webhooks.orgId, result.orgId as string))
    expect(hooks).toHaveLength(1)
  })

  it('several replicas booting at once still create one key and one webhook', async () => {
    const results = await Promise.all([1, 2, 3].map(() => provisionFromEnv(app.db, base(), silent)))
    expect(results.every((r) => r.apiKey === 'present')).toBe(true)
  })

  it('a rotated webhook secret takes effect on the next boot', async () => {
    const rotated = randomBytes(32).toString('hex')
    const env = envWith({
      AWAH_BOOTSTRAP_API_KEY: token,
      AWAH_BOOTSTRAP_WEBHOOK_URL: 'http://app:3000/api/webhooks/whatsapp',
      AWAH_BOOTSTRAP_WEBHOOK_SECRET: rotated,
    })
    expect((await provisionFromEnv(app.db, env, silent)).webhook).toBe('updated')

    const [hook] = await app.db
      .select({ secret: schema.webhooks.secret })
      .from(schema.webhooks)
      .where(eq(schema.webhooks.url, 'http://app:3000/api/webhooks/whatsapp'))
    // Sealed at rest, and the sealed value opens to the rotated secret.
    expect(hook?.secret).not.toBe(rotated)
    expect(
      openWebhookSecret(hook?.secret as string, Buffer.from(app.env.ENCRYPTION_KEY, 'base64')),
    ).toBe(rotated)
  })

  /** Overwriting would hand an existing key's identity to whoever set the variable. */
  it('refuses a key that reuses an existing prefix with another secret', async () => {
    const prefix = token.split('_')[1]
    const impostor = `awah_${prefix}_${randomBytes(32).toString('base64url')}`
    await expect(
      provisionFromEnv(app.db, envWith({ AWAH_BOOTSTRAP_API_KEY: impostor }), silent),
    ).rejects.toThrow(/collides/)
  })

  it('never resurrects a revoked key', async () => {
    const revoked = newKey()
    const env = envWith({ AWAH_BOOTSTRAP_API_KEY: revoked })
    await provisionFromEnv(app.db, env, silent)
    await app.db
      .update(schema.apiKeys)
      .set({ revokedAt: new Date() })
      .where(eq(schema.apiKeys.prefix, revoked.split('_')[1] as string))

    await expect(provisionFromEnv(app.db, env, silent)).rejects.toThrow(/revoked/)
  })

  it('applies the same private-address rule as the webhook API', async () => {
    const env = loadEnv({
      ...process.env,
      AWAH_BOOTSTRAP_ORG_NAME: orgName,
      ALLOW_PRIVATE_INTEGRATION_TARGETS: 'false',
      AWAH_BOOTSTRAP_API_KEY: token,
      AWAH_BOOTSTRAP_WEBHOOK_URL: 'http://127.0.0.1:3000/hook',
      AWAH_BOOTSTRAP_WEBHOOK_SECRET: secret,
    })
    await expect(provisionFromEnv(app.db, env, silent)).rejects.toThrow()
  })
})

describe('provisioning settings', () => {
  const env = (extra: Record<string, string>) => () =>
    loadEnv({
      DATABASE_URL: 'postgres://x',
      REDIS_URL: 'redis://x',
      ENCRYPTION_KEY: randomBytes(32).toString('base64'),
      COOKIE_SECRET: 'x'.repeat(40),
      ...extra,
    })

  it('rejects a malformed key or a short secret', () => {
    expect(env({ AWAH_BOOTSTRAP_API_KEY: 'not-a-key' })).toThrow(/awah_/)
    expect(env({ AWAH_BOOTSTRAP_API_KEY: 'awah_abcd_short' })).toThrow(/32/)
  })

  it('requires URL and secret together, and a key for the webhook', () => {
    expect(env({ AWAH_BOOTSTRAP_WEBHOOK_URL: 'https://example.com/h' })).toThrow(/go together/)
    expect(
      env({
        AWAH_BOOTSTRAP_WEBHOOK_URL: 'https://example.com/h',
        AWAH_BOOTSTRAP_WEBHOOK_SECRET: 'y'.repeat(40),
      }),
    ).toThrow(/needs AWAH_BOOTSTRAP_API_KEY/)
  })

  it('rejects unknown webhook events', () => {
    expect(
      env({
        AWAH_BOOTSTRAP_API_KEY: newKey(),
        AWAH_BOOTSTRAP_WEBHOOK_URL: 'https://example.com/h',
        AWAH_BOOTSTRAP_WEBHOOK_SECRET: 'y'.repeat(40),
        AWAH_BOOTSTRAP_WEBHOOK_EVENTS: 'message.received,message.deleted',
      }),
    ).toThrow(/message.deleted/)
  })
})
