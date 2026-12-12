import { type Database, inArray, type SQL, sql } from '@awah/db'
import { forbidden, notFound } from '../lib/errors'
import { SessionRepository } from '../repos/sessions'
import type { AuthContext } from './plugin'

/**
 * `sessionScope` in one place.
 *
 * A key limited to some sessions was checked route by route, and the routes
 * that forgot — message history, the outbox, webhooks, integrations, risk,
 * KPIs — let it read and act on every session of the organization. The rule
 * now lives here: the auth preHandler applies it to every `/v1/sessions/:id`
 * route and every `sessionId` query parameter, and listings and lookups by
 * another id use these helpers.
 *
 * Outside the scope the answer is 404, not 403: a 403 would confirm the
 * session exists, which is already information the key should not have.
 */

export function inScope(auth: AuthContext, sessionId: string): boolean {
  return !auth.sessionScope || auth.sessionScope.includes(sessionId)
}

export function assertSessionInScope(auth: AuthContext, sessionId: string): void {
  if (!inScope(auth, sessionId)) throw notFound('Session not found.')
}

/** A WHERE condition limiting a listing to the key's sessions, or nothing for an unscoped caller. */
export function scopeCondition(
  auth: AuthContext,
  column: Parameters<typeof inArray>[0],
): SQL | undefined {
  if (!auth.sessionScope) return undefined
  if (auth.sessionScope.length === 0) return sql`false`
  return inArray(column, auth.sessionScope)
}

/**
 * Org-wide resources (creating sessions, webhooks without a scope) are not for
 * a key that only reaches some sessions.
 */
export function assertUnscoped(auth: AuthContext, action: string): void {
  if (auth.sessionScope) {
    throw forbidden(`A key limited to some sessions cannot ${action}.`)
  }
}

/** True when every session in `wanted` is reachable by the caller. */
export function coversAll(auth: AuthContext, wanted: readonly string[] | null): boolean {
  if (!auth.sessionScope) return true
  if (!wanted) return false
  return wanted.every((id) => auth.sessionScope?.includes(id))
}

/** The session, when it exists in the caller's org and scope; 404 otherwise. */
export async function loadSession(db: Database, auth: AuthContext, sessionId: string) {
  assertSessionInScope(auth, sessionId)
  const session = await new SessionRepository(db, auth.orgId).findById(sessionId)
  if (!session) throw notFound('Session not found.')
  return session
}
