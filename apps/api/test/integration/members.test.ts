import { randomUUID } from 'node:crypto'
import { and, eq, schema } from '@awah/db'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app'
import { loadEnv } from '../../src/env'
import { type SeededOrg, seedOrg, seedUser } from './helpers'

const hasInfra = Boolean(process.env.DATABASE_URL && process.env.REDIS_URL)

describe.skipIf(!hasInfra)('membership changes', () => {
  let app: FastifyInstance
  let org: SeededOrg
  let elsewhere: SeededOrg

  /** Logs in from an address of its own, so the login limit never trips between tests. */
  async function sessionOf(user: { email: string; password: string }) {
    const login = await app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      remoteAddress: `192.0.2.${Math.floor(Math.random() * 250) + 1}`,
      payload: { email: user.email, password: user.password },
    })
    if (login.statusCode !== 200) throw new Error(`login failed: ${login.body}`)
    return { cookie: login.cookies.map((c) => `${c.name}=${c.value}`).join('; ') }
  }

  async function roleOf(orgId: string, userId: string) {
    const [row] = await app.db
      .select({ role: schema.memberships.role })
      .from(schema.memberships)
      .where(and(eq(schema.memberships.orgId, orgId), eq(schema.memberships.userId, userId)))
    return row?.role ?? null
  }

  beforeAll(async () => {
    app = await buildApp(loadEnv())
    await app.ready()
    org = await seedOrg(app.db)
    elsewhere = await seedOrg(app.db)
  })

  afterAll(async () => {
    await org?.cleanup()
    await elsewhere?.cleanup()
    await app?.close()
  })

  it('an admin cannot demote or remove an owner', async () => {
    const owner = await seedUser(app.db, org.orgId, { role: 'owner' })
    const admin = await seedUser(app.db, org.orgId, { role: 'admin' })
    const headers = await sessionOf(admin)

    const demote = await app.inject({
      method: 'PATCH',
      url: `/v1/org/members/${owner.userId}`,
      headers,
      payload: { role: 'viewer' },
    })
    expect(demote.statusCode).toBe(403)

    const remove = await app.inject({
      method: 'DELETE',
      url: `/v1/org/members/${owner.userId}`,
      headers,
    })
    expect(remove.statusCode).toBe(403)
    expect(await roleOf(org.orgId, owner.userId)).toBe('owner')
  })

  /**
   * Two owners demoting each other at the same moment used to both pass the
   * "more than one owner" count and leave the org with none.
   */
  it('two owners demoting each other at once still leave one owner', async () => {
    const team = await seedOrg(app.db)
    const a = await seedUser(app.db, team.orgId, { role: 'owner' })
    const b = await seedUser(app.db, team.orgId, { role: 'owner' })
    const [asA, asB] = await Promise.all([sessionOf(a), sessionOf(b)])

    const results = await Promise.all([
      app.inject({
        method: 'PATCH',
        url: `/v1/org/members/${b.userId}`,
        headers: asA,
        payload: { role: 'admin' },
      }),
      app.inject({
        method: 'PATCH',
        url: `/v1/org/members/${a.userId}`,
        headers: asB,
        payload: { role: 'admin' },
      }),
    ])

    const owners = await app.db
      .select({ userId: schema.memberships.userId })
      .from(schema.memberships)
      .where(and(eq(schema.memberships.orgId, team.orgId), eq(schema.memberships.role, 'owner')))
    expect(owners).toHaveLength(1)
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409])
    await team.cleanup()
  })

  /**
   * Binding an existing account by email attached another org's user without
   * their consent and revealed who had an account. Every existing email gets
   * the same refusal now, with nothing about the account in it.
   */
  it('does not attach an existing account, and answers alike wherever it belongs', async () => {
    const owner = await seedUser(app.db, org.orgId, { role: 'owner' })
    const headers = await sessionOf(owner)
    const stranger = await seedUser(app.db, elsewhere.orgId, { role: 'owner' })
    const colleague = await seedUser(app.db, org.orgId, { role: 'viewer' })

    const add = (email: string) =>
      app.inject({
        method: 'POST',
        url: '/v1/org/members',
        headers,
        payload: { email, role: 'admin', name: 'Alguem', password: 'senha-bem-longa-123' },
      })

    const foreign = await add(stranger.email)
    const local = await add(colleague.email)
    expect(foreign.statusCode).toBe(409)
    expect(local.statusCode).toBe(409)
    expect(foreign.json().error.message).toBe(local.json().error.message)
    expect(foreign.body).not.toContain(stranger.userId)
    expect(await roleOf(org.orgId, stranger.userId)).toBeNull()

    const fresh = await add(`novo-${randomUUID().slice(0, 8)}@example.invalid`)
    expect(fresh.statusCode).toBe(201)
  })
})
