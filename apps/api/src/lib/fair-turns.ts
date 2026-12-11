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
