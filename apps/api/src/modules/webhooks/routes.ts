import { and, desc, eq, type SQL, schema, sql } from '@awah/db'
import type { FastifyInstance } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'
import { type AuthContext, requireAuth } from '../../auth/plugin'
import { coversAll } from '../../auth/scope'
import { randomToken } from '../../lib/crypto'
import { conflict, forbidden, notFound } from '../../lib/errors'
import { assertPublicTarget, targetPolicy } from '../../lib/net-guard'
import { replayDeadDeliveries, WEBHOOK_EVENTS } from '../../webhooks/emit'
import { sealWebhookSecret } from '../../webhooks/secret'

const webhookSchema = z.object({
  id: z.string(),
  url: z.string(),
  events: z.array(z.string()),
  sessionScope: z.array(z.string()).nullable(),
  active: z.boolean(),
  createdAt: z.date(),
})

const eventField = z.enum([...WEBHOOK_EVENTS, '*'])

/**
 * The subscriptions a key limited to some sessions may see and manage: those
 * scoped to sessions it reaches, all of them. A subscription with no scope
 * observes every session of the org, so it is out of reach for such a key.
 */
function visibleWebhooks(auth: AuthContext): SQL | undefined {
  if (!auth.sessionScope) return undefined
  if (auth.sessionScope.length === 0) return sql`false`
  const ids = sql.join(
    auth.sessionScope.map((id) => sql`${id}::uuid`),
    sql`, `,
  )
  return sql`(${schema.webhooks.sessionScope} IS NOT NULL AND ${schema.webhooks.sessionScope} <@ ARRAY[${ids}]::uuid[])`
}

function assertSubscribable(auth: AuthContext, wanted: string[] | null | undefined): void {
  if (!coversAll(auth, wanted ?? null)) {
    throw forbidden(
      'A key limited to some sessions can only subscribe to those sessions: set sessionScope within its own.',
    )
  }
}

export async function webhookRoutes(app: FastifyInstance) {
  const route = app.withTypeProvider<ZodTypeProvider>()
  const encryptionKey = Buffer.from(app.env.ENCRYPTION_KEY, 'base64')

  route.get(
    '/v1/webhooks',
    {
      preHandler: app.requirePermission('webhook:read'),
      schema: {
        tags: ['webhooks'],
        summary: 'List subscriptions',
        description: 'The signing secret is never returned after creation.',
        response: { 200: z.object({ webhooks: z.array(webhookSchema) }) },
      },
    },
    async (request) => {
      const auth = requireAuth(request)
      const webhooks = await app.db
        .select({
          id: schema.webhooks.id,
          url: schema.webhooks.url,
          events: schema.webhooks.events,
          sessionScope: schema.webhooks.sessionScope,
          active: schema.webhooks.active,
          createdAt: schema.webhooks.createdAt,
        })
        .from(schema.webhooks)
        .where(and(eq(schema.webhooks.orgId, auth.orgId), visibleWebhooks(auth)))
        .orderBy(desc(schema.webhooks.createdAt))

      return { webhooks }
    },
  )

  route.post(
    '/v1/webhooks',
    {
      preHandler: app.requirePermission('webhook:write'),
      schema: {
        tags: ['webhooks'],
        summary: 'Create subscription',
        description:
          'The secret appears only once, in this response. Use it to validate the x-awah-signature header.',
        body: z.object({
          url: z.string().url(),
          events: z.array(eventField).min(1).describe('Use "*" to receive all of them.'),
          sessionScope: z.array(z.string().uuid()).nullish(),
        }),
        response: { 201: z.object({ webhook: webhookSchema, secret: z.string() }) },
      },
    },
    async (request, reply) => {
      const auth = requireAuth(request)
      assertSubscribable(auth, request.body.sessionScope)
      await assertPublicTarget(request.body.url, targetPolicy(app.env))
      const secret = randomToken(32)

      const [webhook] = await app.db.transaction(async (tx) => {
        // Counted under a lock per organization, so two creations at once cannot both fit.
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtextextended(${`webhooks:${auth.orgId}`}, 0))`,
        )
        const [existing] = await tx
          .select({ count: sql<number>`count(*)::int` })
          .from(schema.webhooks)
          .where(eq(schema.webhooks.orgId, auth.orgId))
        if ((existing?.count ?? 0) >= app.env.WEBHOOK_MAX_PER_ORG) {
          throw conflict(
            `This organization already has ${app.env.WEBHOOK_MAX_PER_ORG} webhooks, the limit. Remove one before adding another.`,
          )
        }
        return tx
          .insert(schema.webhooks)
          .values({
            orgId: auth.orgId,
            url: request.body.url,
            secret: sealWebhookSecret(secret, encryptionKey),
            events: request.body.events,
            sessionScope: request.body.sessionScope ?? null,
          })
          .returning({
            id: schema.webhooks.id,
            url: schema.webhooks.url,
            events: schema.webhooks.events,
            sessionScope: schema.webhooks.sessionScope,
            active: schema.webhooks.active,
            createdAt: schema.webhooks.createdAt,
          })
      })

      if (!webhook) throw new Error('failed to create webhook')
      return reply.code(201).send({ webhook, secret })
    },
  )

  route.patch(
    '/v1/webhooks/:id',
    {
      preHandler: app.requirePermission('webhook:write'),
      schema: {
        tags: ['webhooks'],
        summary: 'Update subscription',
        params: z.object({ id: z.string().uuid() }),
        body: z.object({
          url: z.string().url().optional(),
          events: z.array(eventField).min(1).optional(),
          active: z.boolean().optional(),
          sessionScope: z.array(z.string().uuid()).nullish(),
        }),
        response: { 200: webhookSchema },
      },
    },
    async (request) => {
      const auth = requireAuth(request)
      if (request.body.sessionScope !== undefined) {
        assertSubscribable(auth, request.body.sessionScope)
      }
      // A subscription that starts public and is edited to point inside would
      // walk straight past a check that only ran on creation.
      if (request.body.url) {
        await assertPublicTarget(request.body.url, targetPolicy(app.env))
      }

      const [updated] = await app.db
        .update(schema.webhooks)
        .set({ ...request.body, updatedAt: new Date() })
        .where(
          and(
            eq(schema.webhooks.id, request.params.id),
            eq(schema.webhooks.orgId, auth.orgId),
            visibleWebhooks(auth),
          ),
        )
        .returning({
          id: schema.webhooks.id,
          url: schema.webhooks.url,
          events: schema.webhooks.events,
          sessionScope: schema.webhooks.sessionScope,
          active: schema.webhooks.active,
          createdAt: schema.webhooks.createdAt,
        })

      if (!updated) throw notFound('Webhook not found.')
      return updated
    },
  )

  route.delete(
    '/v1/webhooks/:id',
    {
      preHandler: app.requirePermission('webhook:write'),
      schema: {
        tags: ['webhooks'],
        summary: 'Delete subscription',
        params: z.object({ id: z.string().uuid() }),
        response: { 204: z.null() },
      },
    },
    async (request, reply) => {
      const auth = requireAuth(request)
      const rows = await app.db
        .delete(schema.webhooks)
        .where(
          and(
            eq(schema.webhooks.id, request.params.id),
            eq(schema.webhooks.orgId, auth.orgId),
            visibleWebhooks(auth),
          ),
        )
        .returning({ id: schema.webhooks.id })

      if (rows.length === 0) throw notFound('Webhook not found.')
      return reply.code(204).send(null)
    },
  )

  route.get(
    '/v1/webhooks/deliveries',
    {
      preHandler: app.requirePermission('webhook:read'),
      schema: {
        tags: ['webhooks'],
        summary: 'Deliveries and dead queue',
        description: 'Filter by status=dead to see what exhausted its attempts.',
        querystring: z.object({
          status: z.enum(['pending', 'delivering', 'delivered', 'retrying', 'dead']).optional(),
          limit: z.coerce.number().int().min(1).max(500).default(100),
        }),
        response: {
          200: z.object({
            deliveries: z.array(
              z.object({
                id: z.string(),
                webhookId: z.string(),
                eventType: z.string(),
                status: z.string(),
                attempts: z.number(),
                responseStatus: z.number().nullable(),
                lastError: z.string().nullable(),
                createdAt: z.date(),
                deliveredAt: z.date().nullable(),
              }),
            ),
          }),
        },
      },
    },
    async (request) => {
      const auth = requireAuth(request)
      const conditions = [eq(schema.webhookDeliveries.orgId, auth.orgId)]
      const visible = visibleWebhooks(auth)
      if (visible) {
        conditions.push(
          sql`${schema.webhookDeliveries.webhookId} IN (SELECT id FROM webhooks WHERE ${visible})`,
        )
      }
      if (request.query.status) {
        conditions.push(eq(schema.webhookDeliveries.status, request.query.status))
      }

      const deliveries = await app.db
        .select({
          id: schema.webhookDeliveries.id,
          webhookId: schema.webhookDeliveries.webhookId,
          eventType: schema.webhookDeliveries.eventType,
          status: schema.webhookDeliveries.status,
          attempts: schema.webhookDeliveries.attempts,
          responseStatus: schema.webhookDeliveries.responseStatus,
          lastError: schema.webhookDeliveries.lastError,
          createdAt: schema.webhookDeliveries.createdAt,
          deliveredAt: schema.webhookDeliveries.deliveredAt,
        })
        .from(schema.webhookDeliveries)
        .where(and(...conditions))
        .orderBy(desc(schema.webhookDeliveries.createdAt))
        .limit(request.query.limit)

      return { deliveries }
    },
  )

  route.post(
    '/v1/webhooks/deliveries/replay',
    {
      preHandler: app.requirePermission('webhook:write'),
      schema: {
        tags: ['webhooks'],
        summary: 'Reprocess dead queue',
        description:
          'With no body, requeues every dead delivery in the organization. With ids, only the ones given.',
        body: z
          .object({ ids: z.array(z.string().uuid()).optional() })
          .optional()
          .default({}),
        response: { 202: z.object({ replayed: z.number() }) },
      },
    },
    async (request, reply) => {
      const auth = requireAuth(request)
      const visible = visibleWebhooks(auth)
      const replayed = await replayDeadDeliveries(
        app.db,
        auth.orgId,
        request.body?.ids,
        visible ? sql`webhook_id IN (SELECT id FROM webhooks WHERE ${visible})` : undefined,
      )
      return reply.code(202).send({ replayed })
    },
  )
}
