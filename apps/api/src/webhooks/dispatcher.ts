import { type Database, sql } from '@awah/db'
import { exponentialBackoff } from '../lib/backoff'
import { AppError } from '../lib/errors'
import { safeFetch, type TargetPolicy } from '../lib/net-guard'
import type { ManagerLogger } from '../sessions/manager'
import { openWebhookSecret } from './secret'
import { SIGNATURE_HEADER, sign, TIMESTAMP_HEADER } from './signature'

export interface WebhookDispatcherDeps {
  db: Database
  /** Opens the signing secrets, sealed at rest. */
  encryptionKey: Buffer
  logger: ManagerLogger
  intervalMs: number
  batchSize: number
  requestTimeoutMs: number
  /**
   * Ceiling on the retry ladder, above whatever the row itself says.
   *
   * The column defaults to eight, which with exponential backoff spans hours —
   * right for a receiver that is down for the afternoon, and impossible to
   * observe. Applying the ceiling here rather than at insert time means it also
   * governs deliveries that were already queued when it changed.
   */
  maxAttempts: number
  /**
   * Where deliveries may go: public addresses, plus the exact host:port pairs
   * in PRIVATE_TARGET_ALLOWLIST.
   *
   * Checked again here, and not only when the subscription was created,
   * because a name that resolved to a public address then can resolve to
   * 127.0.0.1 now — and because rows written before this check existed are
   * still in the table.
   */
  targets: TargetPolicy
  /**
   * Destinations that skip the check, matched exactly.
   *
   * One caller uses it: the demo's own sink, which is this instance posting to
   * itself on loopback. That is a loop, not a way into a network the caller
   * could not already reach — and without the exception a demo on a laptop
   * would show every webhook dead, which is the opposite of what it is there
   * to demonstrate.
   */
  allowTargets?: readonly string[]
  /** Injected in tests. Defaults to the system resolver. */
  resolve?: (hostname: string) => Promise<string[]>
  /**
   * Absolute ceiling on one organization's deliveries in flight on this node.
   * Below it, the slots are shared equally among the organizations with work,
   * minus one kept free — see `claim`.
   */
  perOrgInFlight?: number
  /** Outcome and duration of each attempt, for metrics. */
  observeDelivery?: (outcome: 'delivered' | 'retrying' | 'dead', seconds: number) => void
}

interface PendingDelivery {
  id: string
  orgId: string
  url: string
  secret: string
  eventType: string
  payload: unknown
  attempts: number
  maxAttempts: number
}

/**
 * Webhook delivery with retries and a dead-letter queue.
 *
 * It exists for the same reason the outbox does: a webhook fired and forgotten
 * is an event lost in silence. The integrator finds out weeks later that
 * messages are missing, with no trace of where they went.
 */
export class WebhookDispatcher {
  private timer: NodeJS.Timeout | null = null
  private stopped = true
  private ticking = false
  /** Deliveries under way on this node, by id, with their organization. */
  private readonly inFlight = new Map<string, string>()
  private readonly running = new Set<Promise<void>>()

  constructor(private readonly deps: WebhookDispatcherDeps) {}

  start(): void {
    if (!this.stopped) return
    this.stopped = false
    this.scheduleNext()
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    await Promise.allSettled([...this.running])
  }

  private get perOrgInFlight(): number {
    return this.deps.perOrgInFlight ?? this.deps.batchSize
  }

  private scheduleNext(): void {
    if (this.stopped) return
    this.timer = setTimeout(() => {
      void this.tick().finally(() => this.scheduleNext())
    }, this.deps.intervalMs)
  }

  private async tick(): Promise<void> {
    if (this.ticking || this.stopped) return
    this.ticking = true

    /*
     * The cycle no longer waits for its batch. It used to: one tenant's
     * receivers that hang until the timeout held every cycle — and every other
     * tenant — for that long. Now each cycle fills the free slots and leaves,
     * and each delivery frees its slot when it ends.
     */
    try {
      const free = this.deps.batchSize - this.inFlight.size
      if (free <= 0) return
      const pending = await this.claim(free)
      for (const delivery of pending) {
        this.inFlight.set(delivery.id, delivery.orgId)
        const run: Promise<void> = this.deliver(delivery)
          .catch((error) => this.deps.logger.error({ err: error }, 'webhook delivery failed'))
          .finally(() => {
            this.inFlight.delete(delivery.id)
            this.running.delete(run)
          })
        this.running.add(run)
      }
    } catch (error) {
      this.deps.logger.error({ err: error }, 'webhook cycle failed')
    } finally {
      this.ticking = false
    }
  }

  /**
   * Same strategy as the outbox: the conditional UPDATE is what guarantees exclusivity.
   *
   * Taken in turns across organizations — each one's oldest first, then each
   * one's second — and never more than an organization's share: the batch
   * minus one, split equally among the organizations with work waiting or in
   * flight. The one left over is always free for an organization that has
   * nothing in flight yet. Half the batch per organization, as before, let two
   * tenants with hanging receivers hold every slot between them.
   */
  private async claim(free: number): Promise<PendingDelivery[]> {
    const cap = this.perOrgInFlight
    const busy: Record<string, number> = {}
    for (const orgId of this.inFlight.values()) busy[orgId] = (busy[orgId] ?? 0) + 1
    const result = await this.deps.db.execute(sql`
      WITH due_orgs AS (
        SELECT DISTINCT d.org_id
        FROM webhook_deliveries d
        JOIN webhooks w ON w.id = d.webhook_id AND w.active = true
        WHERE d.status IN ('pending', 'retrying') AND d.available_at <= now()
      ),
      busy AS (
        SELECT key AS org_id, value::int AS n FROM jsonb_each_text(${JSON.stringify(busy)}::jsonb)
      ),
      share AS (
        SELECT LEAST(${cap}, GREATEST(1, (${this.deps.batchSize} - 1) / GREATEST(1, count(*))))::int AS n
        FROM (SELECT org_id::text FROM due_orgs UNION SELECT org_id FROM busy) orgs
      ),
      ranked AS (
        SELECT x.id, x.created_at, x.turn
        FROM due_orgs o
        CROSS JOIN LATERAL (
          SELECT d.id, d.created_at, row_number() OVER (ORDER BY d.created_at) AS turn
          FROM webhook_deliveries d
          JOIN webhooks w ON w.id = d.webhook_id AND w.active = true
          WHERE d.org_id = o.org_id
            AND d.status IN ('pending', 'retrying')
            AND d.available_at <= now()
          ORDER BY d.created_at
          LIMIT GREATEST(0, (SELECT n FROM share) - COALESCE((SELECT b.n FROM busy b WHERE b.org_id = o.org_id::text), 0))
        ) x
      ),
      picked AS (
        SELECT id FROM ranked ORDER BY turn, created_at LIMIT ${free}
      )
      UPDATE webhook_deliveries d
      SET status = 'delivering', attempts = d.attempts + 1
      FROM webhooks w
      WHERE d.webhook_id = w.id
        AND w.active = true
        AND d.status IN ('pending', 'retrying')
        AND d.id IN (SELECT id FROM picked)
      RETURNING d.id, d.org_id, d.event_type, d.payload, d.attempts, d.max_attempts, w.url, w.secret
    `)

    return [...result].map((row) => {
      const r = row as Record<string, unknown>
      return {
        id: String(r.id),
        orgId: String(r.org_id),
        url: String(r.url),
        secret: openWebhookSecret(String(r.secret), this.deps.encryptionKey),
        eventType: String(r.event_type),
        payload: r.payload,
        attempts: Number(r.attempts),
        maxAttempts: Number(r.max_attempts),
      }
    })
  }

  private async deliver(delivery: PendingDelivery): Promise<void> {
    const body = JSON.stringify({
      event: delivery.eventType,
      data: delivery.payload,
      deliveryId: delivery.id,
    })
    const timestamp = Math.floor(Date.now() / 1000)

    const startedAt = Date.now()
    const elapsed = () => (Date.now() - startedAt) / 1000

    // The demo's own sink is this instance on loopback, matched exactly.
    const ownSink = Boolean(this.deps.allowTargets?.includes(delivery.url))

    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), this.deps.requestTimeoutMs)

    try {
      // Checked here, at every attempt and on every redirect hop.
      const response = await safeFetch(
        delivery.url,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            [SIGNATURE_HEADER]: sign(body, delivery.secret, timestamp),
            [TIMESTAMP_HEADER]: String(timestamp),
            'user-agent': 'awah-webhooks/1',
          },
          body,
          signal: controller.signal,
        },
        {
          ...this.deps.targets,
          ...(ownSink ? { allowPrivate: true } : {}),
          resolve: this.deps.resolve ?? this.deps.targets.resolve,
          maxBytes: 64 * 1024,
        },
      )

      if (response.ok) {
        // Read off and dropped: an unread body kept the socket open, one per delivery.
        await discard(response)
        await this.markDelivered(delivery.id, response.status)
        this.deps.observeDelivery?.('delivered', elapsed())
        return
      }

      /**
       * A 4xx that is neither 408 nor 429 is an error in the payload or in the
       * route: repeating does not fix it and only burns an attempt. Straight to
       * the dead-letter queue.
       */
      const permanent =
        response.status >= 400 &&
        response.status < 500 &&
        response.status !== 408 &&
        response.status !== 429

      const outcome = await this.markFailed(
        delivery,
        `HTTP ${response.status}`,
        response.status,
        /*
         * The receiver's answer is not kept: it can be an internal page, it can
         * echo message content, and nothing needs it — the status says what
         * went wrong.
         */
        await discard(response),
        permanent,
      )
      this.deps.observeDelivery?.(outcome, elapsed())
    } catch (error) {
      /*
       * A refused destination goes straight to the dead queue rather than
       * being retried: the address will not become public on the fourth
       * attempt, and each attempt is a request this server makes into its own
       * network.
       */
      if (error instanceof AppError) {
        await this.markFailed(delivery, error.message, null, null, true)
        this.deps.observeDelivery?.('dead', elapsed())
        return
      }

      const message =
        error instanceof Error && error.name === 'AbortError'
          ? `tempo esgotado após ${this.deps.requestTimeoutMs}ms`
          : error instanceof Error
            ? error.message
            : String(error)

      const outcome = await this.markFailed(delivery, message, null, null, false)
      this.deps.observeDelivery?.(outcome, elapsed())
    } finally {
      clearTimeout(timeout)
    }
  }

  private async markDelivered(id: string, status: number): Promise<void> {
    await this.deps.db.execute(sql`
      UPDATE webhook_deliveries
      SET status = 'delivered', response_status = ${status}, delivered_at = now(), last_error = NULL
      WHERE id = ${id}::uuid
    `)
  }

  private async markFailed(
    delivery: PendingDelivery,
    error: string,
    responseStatus: number | null,
    responseBody: string | null,
    permanent: boolean,
  ): Promise<'retrying' | 'dead'> {
    const teto = Math.min(delivery.maxAttempts, this.deps.maxAttempts)
    const exhausted = permanent || delivery.attempts >= teto
    const delay = exponentialBackoff({
      attempt: delivery.attempts,
      baseMs: 5000,
      capMs: 3_600_000,
    })

    await this.deps.db.execute(sql`
      UPDATE webhook_deliveries
      SET status = ${exhausted ? 'dead' : 'retrying'}::webhook_delivery_status,
          last_error = ${error.slice(0, 1000)},
          response_status = ${responseStatus},
          response_body = ${responseBody},
          available_at = ${exhausted ? sql`available_at` : sql`now() + (${delay} || ' milliseconds')::interval`}
      WHERE id = ${delivery.id}::uuid
    `)

    if (exhausted) {
      this.deps.logger.error(
        { deliveryId: delivery.id, attempts: delivery.attempts, error, permanent },
        'webhook went to the dead-letter queue',
      )
    }

    return exhausted ? 'dead' : 'retrying'
  }
}

/** Drops the receiver's answer; always null, which is what gets stored. */
async function discard(response: Response): Promise<null> {
  await response.body?.cancel().catch(() => undefined)
  return null
}
