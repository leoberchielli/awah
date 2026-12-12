import { randomBytes } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app'
import { loadEnv } from '../../src/env'
import { type SeededOrg, seedOrg } from './helpers'

const hasInfra = Boolean(process.env.DATABASE_URL && process.env.REDIS_URL)

/** Each test speaks from its own address, so the buckets it fills are its own. */
const address = () => `198.51.100.${Math.floor(Math.random() * 250) + 1}`
const forgedKey = (prefix = randomBytes(6).toString('hex')) =>
  `awah_${prefix}_${randomBytes(24).toString('base64url')}`

/**
 * The limiter's subject has to be something the caller cannot choose. A
 * well-formed but unverified key used to be the bucket: a fresh made-up key
 * per request bought a fresh allowance on the login route, and someone who
 * knew a key's public prefix could exhaust that key's allowance for it.
 */
describe.skipIf(!hasInfra)('rate limit subjects', () => {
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

  it('login counts by IP, whatever key the header carries', async () => {
    const remoteAddress = address()
    const statuses: number[] = []
    for (let i = 0; i < 12; i++) {
      const response = await app.inject({
        method: 'POST',
        url: '/v1/auth/login',
        remoteAddress,
        headers: { authorization: `Bearer ${forgedKey()}` },
        payload: { email: 'ninguem@example.invalid', password: 'senha-errada-123' },
      })
      statuses.push(response.statusCode)
    }
    expect(statuses.slice(0, 10).every((s) => s !== 429)).toBe(true)
    expect(statuses.slice(10)).toEqual([429, 429])
  })

  it("forged requests with a key's prefix do not spend that key's allowance", async () => {
    const prefix = org.token.split('_')[1] as string
    const remoteAddress = address()
    let last = 0
    for (let i = 0; i < 301; i++) {
      const response = await app.inject({
        url: '/v1/sessions',
        remoteAddress,
        headers: { authorization: `Bearer ${forgedKey(prefix)}` },
      })
      last = response.statusCode
    }
    // The forger's own address ran out…
    expect(last).toBe(429)

    // …and the real key, from that same address, is untouched.
    const real = await app.inject({
      url: '/v1/sessions',
      remoteAddress,
      headers: { authorization: `Bearer ${org.token}` },
    })
    expect(real.statusCode).toBe(200)
  })
})
