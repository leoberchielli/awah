import { type SQL, sql } from '@awah/db'
import type { FastifyInstance } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'
import { type AuthContext, requireAuth } from '../../auth/plugin'
import { safeEqual } from '../../lib/crypto'
import { badRequest, unauthorized } from '../../lib/errors'
import { MetricsRepository } from '../../repos/metrics'

const seriesSchema = z.object({
  metric: z.string(),
  points: z.array(z.object({ bucket: z.date(), value: z.number() })),
})

const windowLabel = z.object({
  hours: z.coerce.number().int().min(1).max(720).default(24),
  sessionId: z.string().uuid().optional(),
})

/**
 * The session a KPI is computed for. Null means the whole org, which a key
 * limited to some sessions never gets: with one session in its scope that is
 * the one, with more it has to say which (the auth preHandler already refused
 * a `sessionId` outside the scope).
 */
function kpiSession(auth: AuthContext, requested: string | undefined): string | null {
  if (requested) return requested
  if (!auth.sessionScope) return null
  if (auth.sessionScope.length === 1) return auth.sessionScope[0] ?? null
  throw badRequest('A key limited to some sessions has to pass sessionId.')
}

/** For the per-session listing: the chosen session, or the key's scope, or everything. */
function kpiSessionsWithin(auth: AuthContext, requested: string | undefined) {
  const ids = requested ? [requested] : auth.sessionScope
  return (column: SQL) => {
    if (!ids) return sql``
    if (ids.length === 0) return sql` AND false`
    return sql` AND ${column} IN (${sql.join(
      ids.map((id) => sql`${id}::uuid`),
      sql`, `,
    )})`
  }
}

/** `AND <column> = <session>` when a session was chosen, nothing otherwise. */
const onlySession = (column: SQL, sessionId: string | null) =>
  sessionId ? sql` AND ${column} = ${sessionId}::uuid` : sql``

export async function metricsRoutes(app: FastifyInstance) {
  const route = app.withTypeProvider<ZodTypeProvider>()

  const cutoff = (hours: number) => new Date(Date.now() - hours * 60 * 60 * 1000)

  /**
   * Prometheus scrape.
   *
   * It sits outside `/v1` and outside the API key scheme because what scrapes
   * metrics is the collector, not an integrator. The protection is a dedicated
   * token: without it, the URL would hand message volume, session count and the
   * health of the operation to anyone who reached the port.
   */
  route.get(
    '/metrics',
    {
      schema: {
        tags: ['system'],
        summary: 'Metrics in Prometheus format',
        description:
          'Protected by METRICS_TOKEN, which production requires. Without the token (development only), it answers any request.',
        hide: true,
      },
    },
    async (request, reply) => {
      const expected = app.env.METRICS_TOKEN
      if (expected) {
        const header = request.headers.authorization
        const received = header?.startsWith('Bearer ') ? header.slice(7) : null
        if (!received || !safeEqual(received, expected)) {
          throw unauthorized('Invalid metrics token.')
        }
      }

      await app.metrics.collect(app.db, app.sessions.activeSessionIds().length)
      return reply.type(app.metrics.contentType).send(await app.metrics.render())
    },
  )

  /**
   * Session health.
   *
   * Uptime comes out of the connection events, not out of a heartbeat: the
   * connected/disconnected pair is already recorded, and deriving from there
   * means the number stays right even for periods before this process existed.
   */
  route.get(
    '/v1/kpi/sessions',
    {
      preHandler: app.requirePermission('metrics:read'),
      schema: {
        tags: ['kpi'],
        summary: 'Session health',
        querystring: windowLabel,
        response: {
          200: z.object({
            sessions: z.array(
              z.object({
                sessionId: z.string(),
                name: z.string(),
                status: z.string(),
                disconnects: z.number(),
                reconnects: z.number(),
                lastCause: z.string().nullable(),
                lastDisconnectAt: z.date().nullable(),
                /** Mean time between drops, in minutes. Null if none in the period. */
                mtbfMinutes: z.number().nullable(),
              }),
            ),
          }),
        },
      },
    },
    async (request) => {
      const auth = requireAuth(request)
      const hours = request.query.hours
      const only = kpiSessionsWithin(auth, request.query.sessionId)

      const result = await app.db.execute(sql`
        WITH eventos AS (
          SELECT e.session_id, e.type, e.cause, e.created_at
          FROM session_events e
          WHERE e.org_id = ${auth.orgId}::uuid
            AND e.created_at >= now() - (${hours} || ' hours')::interval
            ${only(sql`e.session_id`)}
        ),
        contagem AS (
          SELECT session_id,
                 count(*) FILTER (WHERE type IN ('disconnected', 'logged_out')) AS quedas,
                 count(*) FILTER (WHERE type IN ('connected', 'paired')) AS conexoes
          FROM eventos GROUP BY session_id
        ),
        ultima_queda AS (
          SELECT DISTINCT ON (session_id) session_id, cause, created_at
          FROM eventos
          WHERE type IN ('disconnected', 'logged_out')
          ORDER BY session_id, created_at DESC
        )
        SELECT s.id AS session_id, s.name, s.status,
               coalesce(c.quedas, 0) AS quedas,
               coalesce(c.conexoes, 0) AS conexoes,
               u.cause AS ultima_causa,
               u.created_at AS ultima_queda_em,
               CASE WHEN coalesce(c.quedas, 0) > 0
                    THEN (${hours} * 60.0) / c.quedas
                    ELSE NULL END AS mtbf_minutos
        FROM sessions s
        LEFT JOIN contagem c ON c.session_id = s.id
        LEFT JOIN ultima_queda u ON u.session_id = s.id
        WHERE s.org_id = ${auth.orgId}::uuid
          ${only(sql`s.id`)}
        ORDER BY coalesce(c.quedas, 0) DESC, s.name
      `)

      return {
        sessions: [...result].map((row) => {
          const r = row as Record<string, unknown>
          return {
            sessionId: String(r.session_id),
            name: String(r.name),
            status: String(r.status),
            disconnects: Number(r.quedas ?? 0),
            reconnects: Number(r.conexoes ?? 0),
            lastCause: r.ultima_causa ? String(r.ultima_causa) : null,
            lastDisconnectAt: r.ultima_queda_em ? new Date(String(r.ultima_queda_em)) : null,
            mtbfMinutes: r.mtbf_minutos ? Number(r.mtbf_minutos) : null,
          }
        }),
      }
    },
  )

  route.get(
    '/v1/kpi/delivery',
    {
      preHandler: app.requirePermission('metrics:read'),
      schema: {
        tags: ['kpi'],
        summary: 'Deliverability',
        description:
          'ACK funnel, latencies by percentile, and queue depth. Totals come from the aggregates; the queue is current state.',
        querystring: windowLabel,
        response: {
          200: z.object({
            funnel: z.object({
              sent: z.number(),
              delivered: z.number(),
              read: z.number(),
              failed: z.number(),
              deliveryRate: z.number().describe('delivered / sent, between 0 and 1.'),
              readRate: z.number(),
            }),
            latencyMs: z.object({
              p50: z.number().nullable(),
              p95: z.number().nullable(),
              p99: z.number().nullable(),
            }),
            queue: z.object({
              queued: z.number(),
              sending: z.number(),
              dead: z.number(),
            }),
            webhooks: z.object({ delivered: z.number(), dead: z.number() }),
            throughput: z.array(seriesSchema),
          }),
        },
      },
    },
    async (request) => {
      const auth = requireAuth(request)
      const repo = new MetricsRepository(app.db, auth.orgId)
      const since = cutoff(request.query.hours)
      const scope = kpiSession(auth, request.query.sessionId)

      const totals = await repo.totals(
        [
          'messages.outbound',
          'status.delivered',
          'status.read',
          'status.failed',
          'webhook.delivered',
          'webhook.dead',
        ],
        since,
        scope,
      )

      const sent = totals['messages.outbound'] ?? 0
      const delivered = totals['status.delivered'] ?? 0
      const read = totals['status.read'] ?? 0

      /*
       * Percentiles do not sum, so they are averaged in the database.
       *
       * This used to sum them and divide by the number of *buckets*, which is
       * only right on an instance with a single session: with three, each
       * bucket carried three rows and the p50 came out three times what any of
       * them had measured. The demo, running three numbers, is where that
       * finally showed — 14 seconds for messages that arrive in under two.
       */
      const percentis = await repo.means(
        ['latency.delivered.p50', 'latency.delivered.p95', 'latency.delivered.p99'],
        since,
        scope,
      )
      const mean = (value: number | null) => (value === null ? null : Math.round(value))

      const queue = await app.db.execute(sql`
        SELECT status, count(*)::int AS total FROM outbox_messages
        WHERE org_id = ${auth.orgId}::uuid AND status IN ('queued', 'sending', 'dead')
          ${onlySession(sql`session_id`, scope)}
        GROUP BY status
      `)
      const byStatus: Record<string, number> = { queued: 0, sending: 0, dead: 0 }
      for (const row of queue) {
        const r = row as Record<string, unknown>
        byStatus[String(r.status)] = Number(r.total)
      }

      return {
        funnel: {
          sent,
          delivered,
          read,
          failed: totals['status.failed'] ?? 0,
          deliveryRate: sent > 0 ? Number((delivered / sent).toFixed(4)) : 0,
          readRate: sent > 0 ? Number((read / sent).toFixed(4)) : 0,
        },
        latencyMs: {
          p50: mean(percentis['latency.delivered.p50'] ?? null),
          p95: mean(percentis['latency.delivered.p95'] ?? null),
          p99: mean(percentis['latency.delivered.p99'] ?? null),
        },
        queue: {
          queued: byStatus.queued ?? 0,
          sending: byStatus.sending ?? 0,
          dead: byStatus.dead ?? 0,
        },
        webhooks: {
          delivered: totals['webhook.delivered'] ?? 0,
          dead: totals['webhook.dead'] ?? 0,
        },
        throughput: await repo.series({
          metrics: ['messages.outbound', 'messages.inbound'],
          since,
          sessionId: scope,
        }),
      }
    },
  )

  route.get(
    '/v1/kpi/risk',
    {
      preHandler: app.requirePermission('metrics:read'),
      schema: {
        tags: ['kpi'],
        summary: 'Risk and anti-ban',
        querystring: windowLabel,
        response: {
          200: z.object({
            decisions: z.object({
              allowed: z.number(),
              delayed: z.number(),
              throttled: z.number(),
              held: z.number(),
            }),
            newContacts: z.number(),
            scoreSeries: z.array(seriesSchema),
            holdSeries: z.array(seriesSchema),
          }),
        },
      },
    },
    async (request) => {
      const auth = requireAuth(request)
      const repo = new MetricsRepository(app.db, auth.orgId)
      const since = cutoff(request.query.hours)
      const scope = kpiSession(auth, request.query.sessionId)

      const totals = await repo.totals(
        ['risk.allowed', 'risk.delayed', 'risk.throttled', 'risk.held', 'contacts.new'],
        since,
        scope,
      )

      return {
        decisions: {
          allowed: totals['risk.allowed'] ?? 0,
          delayed: totals['risk.delayed'] ?? 0,
          throttled: totals['risk.throttled'] ?? 0,
          held: totals['risk.held'] ?? 0,
        },
        newContacts: totals['contacts.new'] ?? 0,
        scoreSeries: await repo.series({
          metrics: ['risk.score.avg'],
          since,
          sessionId: scope,
        }),
        holdSeries: await repo.series({
          metrics: ['risk.held', 'risk.throttled'],
          since,
          sessionId: scope,
        }),
      }
    },
  )

  /**
   * Business and support.
   *
   * First response time is computed over the conversations, not over the
   * messages: what matters is how long the customer waited until someone spoke
   * to them, and that only exists in the question-answer pair.
   */
  route.get(
    '/v1/kpi/business',
    {
      preHandler: app.requirePermission('metrics:read'),
      schema: {
        tags: ['kpi'],
        summary: 'Business and support',
        querystring: windowLabel,
        response: {
          200: z.object({
            volume: z.array(seriesSchema),
            activeChats: z.number(),
            responseRate: z.number().describe('Inbound conversations that got a reply.'),
            firstResponseSeconds: z.object({
              p50: z.number().nullable(),
              p95: z.number().nullable(),
            }),
            topChats: z.array(
              z.object({ chatId: z.string(), messages: z.number(), lastAt: z.date() }),
            ),
            byType: z.array(z.object({ type: z.string(), count: z.number() })),
          }),
        },
      },
    },
    async (request) => {
      const auth = requireAuth(request)
      const repo = new MetricsRepository(app.db, auth.orgId)
      const hours = request.query.hours
      const since = cutoff(hours)
      const scope = kpiSession(auth, request.query.sessionId)

      const response = await app.db.execute(sql`
        WITH conversas AS (
          SELECT chat_id,
                 count(*) AS total,
                 max(occurred_at) AS ultima,
                 count(*) FILTER (WHERE direction = 'inbound') AS recebidas,
                 count(*) FILTER (WHERE direction = 'outbound') AS enviadas
          FROM messages
          WHERE org_id = ${auth.orgId}::uuid
            AND occurred_at >= now() - (${hours} || ' hours')::interval
            ${onlySession(sql`session_id`, scope)}
          GROUP BY chat_id
        ),
        primeira_resposta AS (
          SELECT m.chat_id,
                 EXTRACT(EPOCH FROM (
                   min(saida.occurred_at) - min(m.occurred_at)
                 )) AS segundos
          FROM messages m
          JOIN messages saida
            ON saida.chat_id = m.chat_id
           AND saida.org_id = m.org_id
           AND saida.direction = 'outbound'
           AND saida.occurred_at > m.occurred_at
          WHERE m.org_id = ${auth.orgId}::uuid
            AND m.direction = 'inbound'
            AND m.occurred_at >= now() - (${hours} || ' hours')::interval
            ${onlySession(sql`m.session_id`, scope)}
            ${onlySession(sql`saida.session_id`, scope)}
          GROUP BY m.chat_id
        )
        SELECT
          (SELECT count(*) FROM conversas) AS conversas_ativas,
          (SELECT count(*) FROM conversas WHERE recebidas > 0) AS com_entrada,
          (SELECT count(*) FROM conversas WHERE recebidas > 0 AND enviadas > 0) AS respondidas,
          (SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY segundos) FROM primeira_resposta) AS p50,
          (SELECT percentile_cont(0.95) WITHIN GROUP (ORDER BY segundos) FROM primeira_resposta) AS p95
      `)

      const r = ([...response][0] ?? {}) as Record<string, unknown>
      const withInput = Number(r.com_entrada ?? 0)
      const respondidas = Number(r.respondidas ?? 0)

      const top = await app.db.execute(sql`
        SELECT chat_id, count(*)::int AS total, max(occurred_at) AS ultima
        FROM messages
        WHERE org_id = ${auth.orgId}::uuid
          AND occurred_at >= now() - (${hours} || ' hours')::interval
          ${onlySession(sql`session_id`, scope)}
        GROUP BY chat_id ORDER BY total DESC LIMIT 10
      `)

      const types = await app.db.execute(sql`
        SELECT type, count(*)::int AS total
        FROM messages
        WHERE org_id = ${auth.orgId}::uuid
          AND occurred_at >= now() - (${hours} || ' hours')::interval
          ${onlySession(sql`session_id`, scope)}
        GROUP BY type ORDER BY total DESC
      `)

      return {
        volume: await repo.series({
          metrics: ['messages.inbound', 'messages.outbound'],
          since,
          sessionId: scope,
        }),
        activeChats: Number(r.conversas_ativas ?? 0),
        responseRate: withInput > 0 ? Number((respondidas / withInput).toFixed(4)) : 0,
        firstResponseSeconds: {
          p50: r.p50 == null ? null : Math.round(Number(r.p50)),
          p95: r.p95 == null ? null : Math.round(Number(r.p95)),
        },
        topChats: [...top].map((row) => {
          const t = row as Record<string, unknown>
          return {
            chatId: String(t.chat_id),
            messages: Number(t.total),
            lastAt: new Date(String(t.ultima)),
          }
        }),
        byType: [...types].map((row) => {
          const t = row as Record<string, unknown>
          return { type: String(t.type), count: Number(t.total) }
        }),
      }
    },
  )
}
