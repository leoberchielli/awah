import { type Database, sql } from '@awah/db'

type Executor = Pick<Database, 'execute'>

/** When each of these organizations was last served on `queue`; missing means never. */
export async function servedAt(
  db: Executor,
  queue: 'outbox' | 'webhooks',
  candidates: ReadonlyArray<{ orgId: string }>,
): Promise<Map<string, Date>> {
  const orgs = [...new Set(candidates.map((c) => c.orgId))]
  if (orgs.length === 0) return new Map()
  const rows = await db.execute(sql`
    SELECT org_id, served_at FROM fair_turns
    WHERE queue = ${queue}
      AND org_id IN (${sql.join(
        orgs.map((id) => sql`${id}::uuid`),
        sql`, `,
      )})
  `)
  const served = new Map<string, Date>()
  for (const row of rows) {
    const r = row as Record<string, unknown>
    served.set(String(r.org_id), new Date(String(r.served_at)))
  }
  return served
}

/** Records that these organizations were just served on `queue`. */
export async function markServed(
  db: Executor,
  queue: 'outbox' | 'webhooks',
  orgIds: readonly string[],
): Promise<void> {
  const orgs = [...new Set(orgIds)]
  if (orgs.length === 0) return
  await db.execute(sql`
    INSERT INTO fair_turns (queue, org_id, served_at)
    SELECT ${queue}, org_id, now()
    FROM unnest(ARRAY[${sql.join(
      orgs.map((id) => sql`${id}::uuid`),
      sql`, `,
    )}]) AS org_id
    ON CONFLICT (queue, org_id) DO UPDATE SET served_at = EXCLUDED.served_at
  `)
}

/** How long a claim waits for another replica's claim before giving up this cycle. */
const CLAIM_LOCK_TIMEOUT = '2s'

/**
 * Runs a claim under an advisory lock that is waited for at most two seconds.
 *
 * Without the timeout, one transaction stalled while holding the lock stopped
 * every claim on every replica. Now a claim that cannot get it in time takes
 * nothing this cycle (an empty result) and tries again on the next.
 */
export async function withClaimLock<T>(
  db: Database,
  key: string,
  claim: (tx: Executor) => Promise<T[]>,
): Promise<T[]> {
  try {
    return await db.transaction(async (tx) => {
      await tx.execute(sql.raw(`SET LOCAL lock_timeout = '${CLAIM_LOCK_TIMEOUT}'`))
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`)
      return claim(tx)
    })
  } catch (error) {
    if (isLockTimeout(error)) return []
    throw error
  }
}

/** Postgres 55P03 (lock_not_available), however the driver wraps it. */
function isLockTimeout(error: unknown): boolean {
  for (let e: unknown = error; e && typeof e === 'object'; e = (e as { cause?: unknown }).cause) {
    if ((e as { code?: unknown }).code === '55P03') return true
  }
  return false
}
