import { describe, expect, it } from 'vitest'
import { requestIdFrom } from '../src/app'
import { loadEnv } from '../src/env'

const BASE = {
  DATABASE_URL: 'postgres://awah:awah@localhost:5432/awah',
  REDIS_URL: 'redis://localhost:6379',
  ENCRYPTION_KEY: 'YXdhaC1kZXYta2V5LW5vdC1mb3ItcHJvZHVjdGlvbiE=',
  COOKIE_SECRET: 'awah-dev-cookie-secret-change-before-production',
}

/** Real keys, generated for the test — not the ones in the repository. */
const OWN_SECRETS = {
  ENCRYPTION_KEY: Buffer.from('a'.repeat(32)).toString('base64'),
  COOKIE_SECRET: 'x'.repeat(48),
  METRICS_TOKEN: 'm'.repeat(32),
}

/**
 * The simulator is not a WhatsApp client: it accepts every send and reports it
 * delivered without anything reaching a phone. Left on in production it fails
 * silently, looks healthy on every screen, and is discovered by the customer
 * who never got an answer — which is why the process refuses to start instead
 * of warning.
 */
describe('the simulator engine in production', () => {
  it('is off by default', () => {
    expect(loadEnv({ ...BASE, ...OWN_SECRETS }).SIMULATOR_ENABLED).toBe(false)
  })

  it('is allowed outside production', () => {
    expect(() =>
      loadEnv({ ...BASE, NODE_ENV: 'development', SIMULATOR_ENABLED: 'true' }),
    ).not.toThrow()
  })

  it('brings the process down in production', () => {
    expect(() =>
      loadEnv({ ...BASE, ...OWN_SECRETS, NODE_ENV: 'production', SIMULATOR_ENABLED: 'true' }),
    ).toThrow(/SIMULATOR_ENABLED/)
  })

  it('the message says what the danger actually is', () => {
    try {
      loadEnv({ ...BASE, ...OWN_SECRETS, NODE_ENV: 'production', SIMULATOR_ENABLED: 'true' })
      expect.unreachable('should have thrown')
    } catch (error) {
      const message = (error as Error).message
      expect(message).toContain('not a WhatsApp client')
      expect(message).toContain('delivered')
    }
  })

  it('production with the flag off starts normally', () => {
    expect(() => loadEnv({ ...BASE, ...OWN_SECRETS, NODE_ENV: 'production' })).not.toThrow()
  })
})

describe('development secrets', () => {
  it('pass outside production', () => {
    expect(() => loadEnv({ ...BASE, NODE_ENV: 'development' })).not.toThrow()
  })

  /**
   * These values ship in this repository's docker-compose and .env.example.
   * Anyone who goes to production with them hands session cookie forgery and
   * auth state decryption to whoever reads the project.
   */
  it('bring the process down in production', () => {
    expect(() => loadEnv({ ...BASE, NODE_ENV: 'production' })).toThrow(/development secrets/i)
  })

  it('the message says which ones they are and how to generate your own', () => {
    try {
      loadEnv({ ...BASE, NODE_ENV: 'production' })
      expect.unreachable('should have thrown')
    } catch (error) {
      const message = (error as Error).message
      expect(message).toContain('ENCRYPTION_KEY')
      expect(message).toContain('COOKIE_SECRET')
      expect(message).toContain('openssl rand')
    }
  })

  it('points only at what is actually weak', () => {
    try {
      loadEnv({
        ...BASE,
        NODE_ENV: 'production',
        ENCRYPTION_KEY: OWN_SECRETS.ENCRYPTION_KEY,
      })
      expect.unreachable('should have thrown')
    } catch (error) {
      // The first line is the accusation; the rest is the recipe, which names both.
      const receipt = (error as Error).message.split('\n')[0] ?? ''
      expect(receipt).toContain('COOKIE_SECRET')
      expect(receipt).not.toContain('ENCRYPTION_KEY')
    }
  })

  it('your own secrets boot in production', () => {
    expect(() => loadEnv({ ...BASE, ...OWN_SECRETS, NODE_ENV: 'production' })).not.toThrow()
  })
})

describe('proxy trust', () => {
  /**
   * The default matters: the per-IP rate limit uses `request.ip`, and trusting
   * `X-Forwarded-For` with no proxy in front lets any client change IP on every
   * request and never hit the limit.
   */
  it('does not trust by default', () => {
    expect(loadEnv(BASE).TRUST_PROXY).toBe(false)
  })

  it('understands the spellings of a boolean', () => {
    expect(loadEnv({ ...BASE, TRUST_PROXY: 'true' }).TRUST_PROXY).toBe(true)
    expect(loadEnv({ ...BASE, TRUST_PROXY: 'yes' }).TRUST_PROXY).toBe(true)
    expect(loadEnv({ ...BASE, TRUST_PROXY: 'false' }).TRUST_PROXY).toBe(false)
    expect(loadEnv({ ...BASE, TRUST_PROXY: '' }).TRUST_PROXY).toBe(false)
  })

  /**
   * Counting hops cannot tell the proxy from a direct client, which forges
   * X-Forwarded-For with enough hops; fastify 5.12 stopped honouring it.
   */
  it('refuses a number of hops', () => {
    expect(() => loadEnv({ ...BASE, TRUST_PROXY: '2' })).toThrow('hop count')
  })

  /** The safe form behind a proxy: trust only the addresses that are the proxy. */
  it('accepts a list of CIDRs', () => {
    expect(loadEnv({ ...BASE, TRUST_PROXY: '10.0.0.0/8,172.16.0.0/12' }).TRUST_PROXY).toBe(
      '10.0.0.0/8,172.16.0.0/12',
    )
  })
})

describe('public address', () => {
  it('is optional', () => {
    expect(loadEnv(BASE).PUBLIC_URL).toBeUndefined()
  })

  it('drops the trailing slash so no URL comes out with a double slash', () => {
    expect(loadEnv({ ...BASE, PUBLIC_URL: 'https://awah.example.com/' }).PUBLIC_URL).toBe(
      'https://awah.example.com',
    )
  })

  it('refuses a value that is not a URL', () => {
    expect(() => loadEnv({ ...BASE, PUBLIC_URL: 'awah.example.com' })).toThrow(/PUBLIC_URL/)
  })
})

describe('request body ceiling', () => {
  it('comes with 1 MiB', () => {
    expect(loadEnv(BASE).BODY_LIMIT_BYTES).toBe(1_048_576)
  })

  it('refuses an absurd ceiling', () => {
    expect(() => loadEnv({ ...BASE, BODY_LIMIT_BYTES: '999999999' })).toThrow(/BODY_LIMIT_BYTES/)
  })
})

describe('published secrets in production', () => {
  const production = { ...BASE, ...OWN_SECRETS, NODE_ENV: 'production' }

  /** docker-compose.demo.yml publishes these on purpose; only a demo may run on them. */
  it('refuses the demo secrets outside a demo', () => {
    expect(() =>
      loadEnv({ ...production, ENCRYPTION_KEY: 'YXdhaC1kZW1vLWtleS1wdWJsaWMtbm90LXNlY3JldCE=' }),
    ).toThrow('ENCRYPTION_KEY')
    expect(() =>
      loadEnv({ ...production, COOKIE_SECRET: 'awah-demo-cookie-secret-published-on-purpose' }),
    ).toThrow('COOKIE_SECRET')
  })

  /**
   * Node decodes base64 leniently, and the published key minus its `=` or
   * plus a newline was the same key under another string — which an exact
   * string comparison let through.
   */
  it('refuses another spelling of a published key', () => {
    for (const spelling of [
      'YXdhaC1kZXYta2V5LW5vdC1mb3ItcHJvZHVjdGlvbiE',
      'YXdhaC1kZXYta2V5LW5vdC1mb3ItcHJvZHVjdGlvbiE=\n',
      'A'.repeat(43),
    ]) {
      expect(() => loadEnv({ ...production, ENCRYPTION_KEY: spelling }), spelling).toThrow()
    }
  })
})

describe('METRICS_TOKEN in production', () => {
  /** Without it, /metrics hands per-session counters of every org to anyone who reaches it. */
  it('is required', () => {
    const { METRICS_TOKEN: _, ...withoutToken } = OWN_SECRETS
    expect(() => loadEnv({ ...BASE, ...withoutToken, NODE_ENV: 'production' })).toThrow(
      'METRICS_TOKEN is required',
    )
  })
})

describe('x-request-id', () => {
  it('keeps a plain token from the proxy and replaces anything else', () => {
    expect(requestIdFrom('abc-123:edge.1')).toBe('abc-123:edge.1')
    for (const forged of ['a'.repeat(129), 'x\nlevel=50 msg=forged', 'a b', '', undefined]) {
      expect(requestIdFrom(forged)).toMatch(/^[0-9a-f-]{36}$/)
    }
    expect(requestIdFrom(['a', 'b'])).toMatch(/^[0-9a-f-]{36}$/)
  })
})
