import type { MessageType } from '@awah/db'
import { type Database, sql } from '@awah/db'
import { pickFair } from '../lib/fair-claim'
import { markServed, servedAt, withClaimLock } from '../lib/fair-turns'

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
 * Three guarantees live here:
 *
 * 1. **FIFO per chat** — `DISTINCT ON (session_id, chat_id) … ORDER BY seq`
 *    offers only the head of each conversation's queue, and the `NOT EXISTS`
 *    stops the next one from being offered while the previous one is still on
 *    its way out. Different chats go on in parallel.
 * 2. **No tenant keeps another waiting** — which heads are taken is decided by
 *    `pickFair` (lib/fair-claim.ts): a fixed ceiling per organization and per
 *    session, a reserve of slots for organizations with nothing in flight,
 *    and the organization served longest ago first. What is in flight comes
 *    from the database (`sending` with a live claim), so it counts every
 *    replica, and the claim runs under an advisory lock so two replicas never
 *    read the same counts and both fill the same share.
 * 3. **Exclusivity between workers** — the `UPDATE … WHERE status = 'queued'`
 *    only affects rows that were still queued.
 */
export interface ClaimFairness {
  /** Send slots on this node, and how many are taken here now. */
  capacity: number
  localInFlight: number
  /** Slots only an organization with nothing in flight may take. */
  reserve: number
  perOrgMax: number
  perSessionMax: number
  /** A `sending` row older than this (no heartbeat) no longer counts as in flight. */
  stuckAfterMs: number
}

export async function claimOutbox(
  db: Database,
  sessionIds: string[],
  limit: number,
  fairness?: ClaimFairness,
): Promise<ClaimedJob[]> {
  if (sessionIds.length === 0 || limit <= 0) return []
  const rules: ClaimFairness = fairness ?? {
    capacity: limit,
    localInFlight: 0,
    reserve: 0,
    perOrgMax: limit,
    perSessionMax: limit,
    stuckAfterMs: 120_000,
  }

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

  return withClaimLock(db, 'awah:outbox:claim', async (tx) => {
    /*
     * The session ceiling is applied before the cut per organization: cutting
     * first let one full session's backlog fill the organization's candidates
     * and hide its other sessions while slots sat free.
     */
    const heads = await tx.execute(sql`
      WITH heads AS (
        SELECT DISTINCT ON (o.session_id, o.chat_id)
          o.id, o.org_id, o.session_id, o.available_at, o.seq, o.attempts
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
      )
      ,
      session_busy AS (
        SELECT session_id, count(*)::int AS n FROM outbox_messages
        WHERE status = 'sending'
          AND updated_at > now() - (${rules.stuckAfterMs} || ' milliseconds')::interval
        GROUP BY session_id
      ),
      within_session AS (
        SELECT h.*
        FROM (
          SELECT h.*, row_number() OVER (PARTITION BY h.session_id ORDER BY (h.attempts > 0), h.available_at, h.seq) AS turn
          FROM heads h
        ) h
        LEFT JOIN session_busy b ON b.session_id = h.session_id
        WHERE h.turn + COALESCE(b.n, 0) <= ${rules.perSessionMax}
      )
      SELECT id, org_id, session_id, available_at, attempts FROM (
        SELECT w.*, row_number() OVER (PARTITION BY w.org_id ORDER BY (w.attempts > 0), w.available_at, w.seq) AS org_turn
        FROM within_session w
      ) ranked
      WHERE org_turn <= ${rules.perOrgMax}
    `)
    const candidates = [...heads].map((row) => {
      const r = row as Record<string, unknown>
      return {
        id: String(r.id),
        orgId: String(r.org_id),
        groupId: String(r.session_id),
        at: new Date(String(r.available_at)),
        attempts: Number(r.attempts),
      }
    })
    if (candidates.length === 0) return []

    const busy = await tx.execute(sql`
      SELECT org_id, session_id, count(*)::int AS n
      FROM outbox_messages
      WHERE status = 'sending'
        AND updated_at > now() - (${rules.stuckAfterMs} || ' milliseconds')::interval
      GROUP BY org_id, session_id
    `)
    const orgInFlight = new Map<string, number>()
    const groupInFlight = new Map<string, number>()
    for (const row of busy) {
      const r = row as Record<string, unknown>
      const n = Number(r.n)
      orgInFlight.set(String(r.org_id), (orgInFlight.get(String(r.org_id)) ?? 0) + n)
      groupInFlight.set(String(r.session_id), n)
    }

    const picked = pickFair(candidates, {
      capacity: rules.capacity,
      localInFlight: rules.localInFlight,
      reserve: rules.reserve,
      perOrgMax: rules.perOrgMax,
      perGroupMax: rules.perSessionMax,
      orgInFlight,
      groupInFlight,
      servedAt: await servedAt(tx, 'outbox', candidates),
      limit,
    })
    if (picked.length === 0) return []

    const result = await tx.execute(sql`
      UPDATE outbox_messages target
      SET status = 'sending', claim_id = gen_random_uuid(), updated_at = now()
      WHERE target.id IN (${sql.join(
        picked.map((c) => sql`${c.id}::uuid`),
        sql`, `,
      )})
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

    const jobs = [...result].map((row) => {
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
    await markServed(
      tx,
      'outbox',
      jobs.map((job) => job.orgId),
    )
    return jobs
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
