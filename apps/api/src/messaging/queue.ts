import type { MessageType } from '@awah/db'
import { type Database, sql } from '@awah/db'

/**
 * Outbox queue operations.
 *
 * Unlike the rest of the data access, these functions cross organizations on
 * purpose: the scheduler is node infrastructure and works over the sessions
 * this process hosts, whoever they belong to. Every read that starts from an
 * HTTP request still goes through the tenant-scoped repository.
 */

export interface ClaimedJob {
  id: string
  orgId: string
  sessionId: string
  chatId: string
  clientMessageId: string
  type: MessageType
  payload: Record<string, unknown>
  attempts: number
  maxAttempts: number
  /** Token of this claim; every finish has to present it. */
  claimId: string
}

/** What identifies one claim of one send. */
export type ClaimRef = Pick<ClaimedJob, 'id' | 'claimId'>

/**
 * Claims up to `limit` eligible sends.
 *
 * Two guarantees live in this query:
 *
 * 1. **FIFO per chat** — `DISTINCT ON (session_id, chat_id) … ORDER BY seq`
 *    takes only the head of each conversation's queue, and the `NOT EXISTS`
 *    stops the next one from being claimed while the previous one is still on
 *    its way out. Different chats go on in parallel.
 * 2. **Exclusivity between workers** — the `UPDATE … WHERE status = 'queued'`
 *    only affects rows that were still queued. If another replica claimed one
 *    in the meantime, the status has already changed and the row simply does
 *    not come back in the RETURNING. Same effect as a SKIP LOCKED, without the
 *    risk of combining an explicit lock with an aggregated subquery.
 */
/**
 * How the claim shares the node's slots, so that no tenant takes them all.
 *
 * Each organization with work waiting (or in flight) gets an equal share of
 * the slots minus one, so at least one slot stays free for an organization
 * that has nothing in flight yet; the share never passes `perOrgMax`, and one
 * session never passes `perSessionMax`. The heads are taken in turns —
 * every organization's first, then every one's second.
 */
export interface ClaimFairness {
  /** Total slots on this node. */
  capacity: number
  /** Deliveries in flight on this node, per organization and per session. */
  busyOrgs: Record<string, number>
  busySessions: Record<string, number>
  perOrgMax: number
  perSessionMax: number
}

const UNLIMITED: ClaimFairness = {
  capacity: 1_000_000,
  busyOrgs: {},
  busySessions: {},
  perOrgMax: 1_000_000,
  perSessionMax: 1_000_000,
}

export async function claimOutbox(
  db: Database,
  sessionIds: string[],
  limit: number,
  fairness: ClaimFairness = UNLIMITED,
): Promise<ClaimedJob[]> {
  if (sessionIds.length === 0 || limit <= 0) return []

  /**
   * One parameter per id, instead of an interpolated array. Interpolating the
   * whole array makes the driver send it as text, and Postgres rejects it with
   * "malformed array literal" — an `IN` with individual parameters is explicit
   * and stays immune to injection.
   */
  const ids = sql.join(
    sessionIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  )

  const result = await db.execute(sql`
    WITH heads AS (
      SELECT DISTINCT ON (o.session_id, o.chat_id)
        o.id, o.org_id::text AS org_id, o.session_id::text AS session_id, o.available_at, o.seq
      FROM outbox_messages o
      WHERE o.status = 'queued'
        AND o.available_at <= now()
        AND o.session_id IN (${ids})
        AND NOT EXISTS (
          SELECT 1 FROM outbox_messages busy
          WHERE busy.session_id = o.session_id
            AND busy.chat_id = o.chat_id
            AND busy.status = 'sending'
        )
      ORDER BY o.session_id, o.chat_id, o.seq
    ),
    busy_orgs AS (
      SELECT key AS org_id, value::int AS n FROM jsonb_each_text(${JSON.stringify(fairness.busyOrgs)}::jsonb)
    ),
    busy_sessions AS (
      SELECT key AS session_id, value::int AS n FROM jsonb_each_text(${JSON.stringify(fairness.busySessions)}::jsonb)
    ),
    orgs AS (
      SELECT org_id FROM heads UNION SELECT org_id FROM busy_orgs
    ),
    share AS (
      SELECT LEAST(${fairness.perOrgMax}, GREATEST(1, (${fairness.capacity} - 1) / GREATEST(1, count(*))))::int AS n
      FROM orgs
    ),
    ranked AS (
      SELECT h.id, h.org_id, h.session_id, h.available_at,
        row_number() OVER (PARTITION BY h.org_id ORDER BY h.available_at, h.seq) AS org_turn,
        row_number() OVER (PARTITION BY h.session_id ORDER BY h.available_at, h.seq) AS session_turn
      FROM heads h
    ),
    picked AS (
      SELECT r.id
      FROM ranked r
      LEFT JOIN busy_orgs bo ON bo.org_id = r.org_id
      LEFT JOIN busy_sessions bs ON bs.session_id = r.session_id
      WHERE r.org_turn + COALESCE(bo.n, 0) <= (SELECT n FROM share)
        AND r.session_turn + COALESCE(bs.n, 0) <= ${fairness.perSessionMax}
      ORDER BY r.org_turn, r.available_at
      LIMIT ${limit}
    )
    UPDATE outbox_messages target
    SET status = 'sending', claim_id = gen_random_uuid(), updated_at = now()
    FROM picked
    WHERE target.id = picked.id
      AND target.status = 'queued'
    RETURNING
      target.id,
      target.org_id,
      target.session_id,
      target.chat_id,
      target.client_message_id,
      target.type,
      target.payload,
      target.attempts,
      target.max_attempts,
      target.claim_id
  `)

  return [...result].map((row) => {
    const r = row as Record<string, unknown>
    return {
      id: String(r.id),
      orgId: String(r.org_id),
      sessionId: String(r.session_id),
      chatId: String(r.chat_id),
      clientMessageId: String(r.client_message_id),
      type: r.type as MessageType,
      payload: (r.payload ?? {}) as Record<string, unknown>,
      attempts: Number(r.attempts),
      maxAttempts: Number(r.max_attempts),
      claimId: String(r.claim_id),
    }
  })
}

/** The claim is still the one this worker holds. */
const holds = (claim: ClaimRef) =>
  sql`id = ${claim.id}::uuid AND status = 'sending' AND claim_id = ${claim.claimId}::uuid`

/**
 * False when the claim is no longer this worker's: the send was recovered as
 * stuck and claimed again. The outcome of that newer attempt wins.
 */
export async function markSent(
  db: Database,
  claim: ClaimRef,
  engineMessageId: string,
): Promise<boolean> {
  const result = await db.execute(sql`
    UPDATE outbox_messages
    SET status = 'sent',
        engine_message_id = ${engineMessageId},
        sent_at = now(),
        updated_at = now(),
        claim_id = NULL,
        last_error = NULL
    WHERE ${holds(claim)}
    RETURNING id
  `)
  return [...result].length > 0
}

/**
 * Proof of life for a claim in progress.
 *
 * A send can legitimately take minutes between claim and finish — typing
 * time, jitter, the risk engine's wait — and `recoverStuck` cannot tell that
 * from a dead process by the clock alone. Without this, a slow send was handed
 * to another worker while still in flight, and the customer got it twice.
 */
export async function touchClaim(db: Database, claim: ClaimRef): Promise<boolean> {
  const result = await db.execute(
    sql`UPDATE outbox_messages SET updated_at = now() WHERE ${holds(claim)} RETURNING id`,
  )
  return [...result].length > 0
}

/**
 * Puts the send back in the queue with a wait, or sends it to the DLQ once the
 * attempts run out. Never drops it: a dead message is still queryable and can
 * be reprocessed.
 */
export async function markFailed(
  db: Database,
  claim: ClaimRef,
  error: string,
  nextDelayMs: number,
): Promise<'queued' | 'dead' | 'lost'> {
  const result = await db.execute(sql`
    UPDATE outbox_messages
    SET attempts = attempts + 1,
        last_error = ${error.slice(0, 2000)},
        updated_at = now(),
        status = CASE
          WHEN attempts + 1 >= max_attempts THEN 'dead'::outbox_status
          ELSE 'queued'::outbox_status
        END,
        available_at = CASE
          WHEN attempts + 1 >= max_attempts THEN available_at
          ELSE now() + (${nextDelayMs} || ' milliseconds')::interval
        END,
        claim_id = NULL
    WHERE ${holds(claim)}
    RETURNING status
  `)

  const first = [...result][0] as { status?: string } | undefined
  if (!first) return 'lost'
  return first.status === 'dead' ? 'dead' : 'queued'
}

/**
 * Holds the send until the budget window opens.
 *
 * A state of its own, separate from `queued`, because the difference matters
 * to whoever is operating: `held` means "the risk engine is protecting your
 * number", with a set time to go out. It consumes no attempt — nothing failed.
 */
export async function hold(
  db: Database,
  claim: ClaimRef,
  until: Date,
  reason: string,
): Promise<void> {
  await db.execute(sql`
    UPDATE outbox_messages
    SET status = 'queued',
        held_reason = ${reason},
        available_at = ${until.toISOString()}::timestamptz,
        claim_id = NULL,
        updated_at = now()
    WHERE ${holds(claim)}
  `)
}

/**
 * Puts it back in the queue without consuming an attempt. Used when the
 * session went down between the claim and the send — nothing failed to
 * deliver, there is just no way out right now.
 */
export async function release(db: Database, claim: ClaimRef, delayMs = 5000): Promise<void> {
  await db.execute(sql`
    UPDATE outbox_messages
    SET status = 'queued',
        available_at = now() + (${delayMs} || ' milliseconds')::interval,
        claim_id = NULL,
        updated_at = now()
    WHERE ${holds(claim)}
  `)
}

/**
 * Frees sends left stuck in 'sending' — the process died between the claim and
 * the finish. Without this, that chat's queue jams forever, since the claim's
 * `NOT EXISTS` would go on seeing a send in progress that no longer exists.
 */
export async function recoverStuck(db: Database, olderThanMs: number): Promise<number> {
  const result = await db.execute(sql`
    UPDATE outbox_messages
    SET status = 'queued', claim_id = NULL, updated_at = now()
    WHERE status = 'sending'
      AND updated_at < now() - (${olderThanMs} || ' milliseconds')::interval
    RETURNING id
  `)

  return [...result].length
}
