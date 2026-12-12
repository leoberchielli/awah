import { randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { loadEnv } from '../src/env'
import { mediaInputSchema, resolveMedia } from '../src/messaging/content'

/**
 * The refusals that matter for security, pinned through a validation-library
 * upgrade (zod 3 → 4). Defaults, coercion, `.url()` and preprocess changed
 * behaviour between the majors; none of these may start to pass.
 */
const prodKey = randomBytes(32).toString('base64')
const valid = {
  DATABASE_URL: 'postgres://awah:awah@localhost:5432/awah',
  REDIS_URL: 'redis://localhost:6379',
  ENCRYPTION_KEY: prodKey,
  COOKIE_SECRET: randomBytes(48).toString('base64'),
}
const production = { ...valid, NODE_ENV: 'production', METRICS_TOKEN: 'm'.repeat(32) }

describe('environment refusals', () => {
  it.each([
    ['a key without its padding', prodKey.replace(/=+$/, '')],
    ['a key with a trailing newline', `${prodKey}\n`],
    ['a key of the wrong size', randomBytes(16).toString('base64')],
    ['a key that is not base64', 'not base64 at all!'],
  ])('refuses %s', (_label, key) => {
    expect(() => loadEnv({ ...valid, ENCRYPTION_KEY: key })).toThrow()
  })

  it('refuses the published development key in production, in any spelling', () => {
    const published = 'YXdhaC1kZXYta2V5LW5vdC1mb3ItcHJvZHVjdGlvbiE='
    expect(() => loadEnv({ ...production, ENCRYPTION_KEY: published })).toThrow()
    expect(() =>
      loadEnv({ ...production, COOKIE_SECRET: 'awah-dev-cookie-secret-change-before-production' }),
    ).toThrow()
  })

  it('refuses the demo secrets outside a demo', () => {
    expect(() =>
      loadEnv({ ...production, ENCRYPTION_KEY: 'YXdhaC1kZW1vLWtleS1wdWJsaWMtbm90LXNlY3JldCE=' }),
    ).toThrow()
  })

  it.each([
    ['a wildcard', '*.internal:80'],
    ['a CIDR', '10.0.0.0/8:80'],
    ['a host without a port', 'app'],
    ['a port out of range', 'app:70000'],
  ])('refuses an allowlist entry with %s', (_label, entry) => {
    expect(() => loadEnv({ ...valid, PRIVATE_TARGET_ALLOWLIST: entry })).toThrow()
  })

  it('refuses ALLOW_PRIVATE_INTEGRATION_TARGETS in production', () => {
    expect(() => loadEnv({ ...production, ALLOW_PRIVATE_INTEGRATION_TARGETS: 'true' })).toThrow()
  })

  it('refuses production without METRICS_TOKEN', () => {
    const { METRICS_TOKEN: _omitted, ...withoutToken } = production
    expect(() => loadEnv(withoutToken)).toThrow()
  })

  it('refuses a short cookie secret and a lease renewed too slowly', () => {
    expect(() => loadEnv({ ...valid, COOKIE_SECRET: 'short' })).toThrow()
    expect(() => loadEnv({ ...valid, LEASE_TTL_MS: '15000', LEASE_RENEW_MS: '13000' })).toThrow()
  })

  it('refuses incomplete or malformed provisioning', () => {
    expect(() =>
      loadEnv({ ...valid, AWAH_BOOTSTRAP_WEBHOOK_URL: 'https://hooks.example.com/awah' }),
    ).toThrow()
    expect(() => loadEnv({ ...valid, AWAH_BOOTSTRAP_API_KEY: 'awah_not-a-key' })).toThrow()
    expect(() =>
      loadEnv({
        ...valid,
        AWAH_BOOTSTRAP_WEBHOOK_URL: 'https://hooks.example.com/awah',
        AWAH_BOOTSTRAP_WEBHOOK_SECRET: 'too-short',
      }),
    ).toThrow()
  })

  it('treats an empty optional as absent, but refuses an invalid one', () => {
    expect(loadEnv({ ...valid, PUBLIC_URL: '' }).PUBLIC_URL).toBeUndefined()
    expect(() => loadEnv({ ...valid, PUBLIC_URL: 'not a url' })).toThrow()
  })

  it('refuses numbers outside their bounds instead of clamping them', () => {
    expect(() => loadEnv({ ...valid, OUTBOX_ORG_SHARE: '0' })).toThrow()
    expect(() => loadEnv({ ...valid, OUTBOX_RESERVE_SHARE: '1' })).toThrow()
    expect(() => loadEnv({ ...valid, PORT: '70000' })).toThrow()
  })
})

describe('media.url refusals', () => {
  it('refuses both or neither of url and base64, and a URL that is not one', () => {
    expect(mediaInputSchema.safeParse({}).success).toBe(false)
    expect(
      mediaInputSchema.safeParse({ url: 'https://cdn.example.com/a.jpg', base64: 'aGVsbG8=' })
        .success,
    ).toBe(false)
    expect(mediaInputSchema.safeParse({ url: 'not a url' }).success).toBe(false)
  })

  it.each([
    'file:///etc/passwd',
    'javascript:alert(1)',
    'http://127.0.0.1/x.jpg',
    'http://[::ffff:127.0.0.1]/x.jpg',
    'http://169.254.169.254/latest/meta-data/',
  ])('never fetches %s', async (url) => {
    await expect(resolveMedia({ url }, { maxBytes: 1024 })).rejects.toThrow()
  })
})
