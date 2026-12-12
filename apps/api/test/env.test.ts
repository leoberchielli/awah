import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { describe, expect, it } from 'vitest'
import { loadEnv } from '../src/env'

const repoFile = (name: string) =>
  readFileSync(new URL(`../../../${name}`, import.meta.url), 'utf8')

const valid = {
  DATABASE_URL: 'postgres://awah:awah@localhost:5432/awah',
  REDIS_URL: 'redis://localhost:6379',
  ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  COOKIE_SECRET: randomBytes(48).toString('base64'),
}

describe('environment validation', () => {
  it('accepts the minimal configuration and applies the defaults', () => {
    const env = loadEnv(valid)
    expect(env.PORT).toBe(2900)
    expect(env.NODE_ENV).toBe('development')
    expect(env.SESSION_TTL_HOURS).toBe(168)
  })

  /**
   * The regression this test prevents: the default was `false`, and the only
   * thing that opened the bootstrap was one line in this repository's
   * docker-compose.yml. Anyone who came in by another door — `docker run` on
   * the published image, a PaaS template, a Kubernetes manifest — reached a
   * setup screen that refused every submission, with no invite path to fall
   * back on because invites need an account that cannot exist yet.
   *
   * The bootstrap route closes itself once an organization exists, and that is
   * what keeps registration from staying open — not this default.
   */
  it('leaves the bootstrap open when nobody said otherwise', () => {
    expect(loadEnv(valid).ALLOW_OPEN_REGISTRATION).toBe(true)
  })

  /**
   * The default the code applies and the value this repository ships are the
   * same promise made in two places. They disagreed, and the half nobody reads
   * is the one every deployment outside this compose file gets.
   */
  it('agrees with the value shipped in docker-compose.yml and .env.example', () => {
    // A regex, not a plain string: the literal `${...}` compose needs here is
    // what biome's noTemplateCurlyInString exists to catch elsewhere.
    expect(repoFile('docker-compose.yml')).toMatch(
      /ALLOW_OPEN_REGISTRATION: \$\{ALLOW_OPEN_REGISTRATION:-true\}/,
    )
    expect(repoFile('.env.example')).toContain('ALLOW_OPEN_REGISTRATION=true')
  })

  it('derives NODE_ID from the hostname when it is not given', () => {
    expect(loadEnv(valid).NODE_ID).toBe(hostname())
    expect(loadEnv({ ...valid, NODE_ID: 'awah-3' }).NODE_ID).toBe('awah-3')
  })

  it('requires an encryption key of exactly 32 bytes', () => {
    expect(() => loadEnv({ ...valid, ENCRYPTION_KEY: 'curta-demais' })).toThrow('ENCRYPTION_KEY')
    expect(() => loadEnv({ ...valid, ENCRYPTION_KEY: randomBytes(16).toString('base64') })).toThrow(
      'ENCRYPTION_KEY',
    )
    expect(() => loadEnv({ ...valid, ENCRYPTION_KEY: randomBytes(64).toString('base64') })).toThrow(
      'ENCRYPTION_KEY',
    )
  })

  it('requires a long cookie secret', () => {
    expect(() => loadEnv({ ...valid, COOKIE_SECRET: 'curto' })).toThrow('COOKIE_SECRET')
  })

  it('complains about a missing dependency', () => {
    const { DATABASE_URL: _omitido, ...withoutDatabase } = valid
    expect(() => loadEnv(withoutDatabase)).toThrow('DATABASE_URL')
  })

  /**
   * `z.coerce.boolean()` would read the string "false" as true, which is
   * exactly the kind of setting that only fails in production.
   */
  it.each([
    ['true', true],
    ['1', true],
    ['yes', true],
    ['on', true],
    ['TRUE', true],
    ['false', false],
    ['0', false],
    ['no', false],
    ['', false],
  ])('reads ALLOW_OPEN_REGISTRATION=%s as %s', (raw, expected) => {
    expect(loadEnv({ ...valid, ALLOW_OPEN_REGISTRATION: raw }).ALLOW_OPEN_REGISTRATION).toBe(
      expected,
    )
  })

  it('refuses a port out of range', () => {
    expect(() => loadEnv({ ...valid, PORT: '70000' })).toThrow('PORT')
    expect(() => loadEnv({ ...valid, PORT: '0' })).toThrow('PORT')
  })

  /**
   * The regression this test prevents: this repo's `docker-compose.yml`
   * declares `PUBLIC_URL: ${PUBLIC_URL:-}` and `METRICS_TOKEN: ${METRICS_TOKEN:-}`
   * to document both variables. Compose hands that to the container as an
   * empty string, not as absent — and the process died at boot with
   * "PUBLIC_URL: Invalid url" for anyone who had just downloaded the compose.
   */
  it.each(['PUBLIC_URL', 'METRICS_TOKEN', 'DASHBOARD_DIR'] as const)(
    'treats an empty %s as not configured',
    (key) => {
      expect(loadEnv({ ...valid, [key]: '' })[key]).toBeUndefined()
    },
  )

  /** Empty NODE_ID is not "no identity" — it means "use the hostname", as absent does. */
  it('treats an empty NODE_ID as not configured', () => {
    expect(loadEnv({ ...valid, NODE_ID: '' }).NODE_ID).toBe(hostname())
  })

  it('whitespace only also counts as not configured', () => {
    expect(loadEnv({ ...valid, PUBLIC_URL: '   ' }).PUBLIC_URL).toBeUndefined()
  })

  /** Empty becomes absent; wrong stays wrong. */
  it('goes on refusing a value that is filled in but invalid', () => {
    expect(() => loadEnv({ ...valid, PUBLIC_URL: 'not-a-url' })).toThrow('PUBLIC_URL')
    expect(() => loadEnv({ ...valid, METRICS_TOKEN: 'curto-demais' })).toThrow('METRICS_TOKEN')
  })

  it('strips the trailing slash from PUBLIC_URL', () => {
    expect(loadEnv({ ...valid, PUBLIC_URL: 'https://awah.example.com//' }).PUBLIC_URL).toBe(
      'https://awah.example.com',
    )
  })
})

describe('private destinations', () => {
  /**
   * The flag opened every private address — loopback, the LAN, cloud
   * metadata — to every webhook and integration URL. Production names its
   * internal destinations instead.
   */
  it('production refuses ALLOW_PRIVATE_INTEGRATION_TARGETS and points at the allowlist', () => {
    expect(() =>
      loadEnv({ ...valid, NODE_ENV: 'production', ALLOW_PRIVATE_INTEGRATION_TARGETS: 'true' }),
    ).toThrow('PRIVATE_TARGET_ALLOWLIST')
  })

  it('keeps it as a development shortcut', () => {
    expect(loadEnv({ ...valid, ALLOW_PRIVATE_INTEGRATION_TARGETS: 'true' })).toBeTruthy()
  })

  it('reads the allowlist as exact host:port pairs and refuses anything wider', () => {
    expect(
      loadEnv({
        ...valid,
        NODE_ENV: 'production',
        METRICS_TOKEN: 'm'.repeat(32),
        PRIVATE_TARGET_ALLOWLIST: 'app:3000',
      }).PRIVATE_TARGET_ALLOWLIST,
    ).toEqual([{ host: 'app', port: 3000 }])
    expect(() => loadEnv({ ...valid, PRIVATE_TARGET_ALLOWLIST: '*:3000' })).toThrow()
    expect(() => loadEnv({ ...valid, PRIVATE_TARGET_ALLOWLIST: '10.0.0.0/8' })).toThrow()
  })
})

describe('lease timings', () => {
  /** 15000/13000 dropped every healthy session at its own step-down deadline. */
  it('refuses renewals slower than a third of the TTL', () => {
    expect(() => loadEnv({ ...valid, LEASE_TTL_MS: '15000', LEASE_RENEW_MS: '13000' })).toThrow(
      'LEASE_RENEW_MS',
    )
    expect(
      loadEnv({ ...valid, LEASE_TTL_MS: '15000', LEASE_RENEW_MS: '5000' }).LEASE_RENEW_MS,
    ).toBe(5000)
  })
})
