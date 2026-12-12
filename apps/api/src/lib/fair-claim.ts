/**
 * Which queued items a node takes when it has free slots, so that no set of
 * tenants — one, a few arriving one after another, or many at once — can keep
 * a newcomer waiting.
 *
 * Used by the outbox and by the webhook dispatcher. Every number here that
 * describes "in flight" comes from the database, so the rules hold across
 * replicas; only the node's own slot count is local, because the slots are.
 *
 * The rules:
 *  - **A fixed ceiling per organization** (`perOrgMax`), the same whatever the
 *    order of arrival. An earlier share no longer survives because the claim
 *    only looked at newcomers.
 *  - **A reserve** (`reserve` slots of the node) that an organization with
 *    nothing in flight anywhere may take, one item at a time. Organizations
 *    already being served stop at `capacity - reserve`, except that a session
 *    with nothing in flight may take a reserved slot while more than half of
 *    the reserve is still free.
 *  - **Turns by organization**: the one with the least in flight goes first,
 *    then the one served longest ago, then by id. Never having been served
 *    does not beat having less in flight — otherwise a crowd of first-timers
 *    keeps an organization with one item in flight waiting behind all of
 *    them. Within an organization, a fresh item before a retry, then the
 *    oldest. A freed slot no longer goes back to whoever just released it.
 */
export interface FairCandidate {
  id: string
  orgId: string
  /** Narrower ceiling inside the organization (a session), when there is one. */
  groupId?: string
  /** Queue order within the organization. */
  at: Date
  /** Attempts already made: a fresh item goes before a retry. */
  attempts?: number
}

export interface FairState {
  /** Slots on this node, and how many are taken here now. */
  capacity: number
  localInFlight: number
  /** Slots only an organization with nothing in flight may take. */
  reserve: number
  /** Most items one organization may have in flight, across replicas. */
  perOrgMax: number
  /** Most items one group may have in flight, across replicas. */
  perGroupMax?: number
  /** In flight now, across replicas, from the database. */
  orgInFlight: ReadonlyMap<string, number>
  groupInFlight?: ReadonlyMap<string, number>
  /** When each organization was last served; missing means never. */
  servedAt: ReadonlyMap<string, Date>
  /** Most items to take in this claim. */
  limit: number
}

export function pickFair(candidates: FairCandidate[], state: FairState): FairCandidate[] {
  const free = Math.min(state.capacity - state.localInFlight, state.limit)
  if (free <= 0 || candidates.length === 0) return []
  let general = Math.max(0, Math.min(free, state.capacity - state.reserve - state.localInFlight))
  let reserved = free - general

  const byOrg = new Map<string, FairCandidate[]>()
  const sorted = [...candidates].sort(
    (a, b) =>
      Math.min(a.attempts ?? 0, 1) - Math.min(b.attempts ?? 0, 1) ||
      a.at.getTime() - b.at.getTime(),
  )
  for (const candidate of sorted) {
    const list = byOrg.get(candidate.orgId)
    if (list) list.push(candidate)
    else byOrg.set(candidate.orgId, [candidate])
  }

  // Least in flight first; then served longest ago (never counts as longest); then id.
  const order = [...byOrg.keys()].sort((a, b) => {
    const fa = state.orgInFlight.get(a) ?? 0
    const fb = state.orgInFlight.get(b) ?? 0
    if (fa !== fb) return fa - fb
    const sa = state.servedAt.get(a)?.getTime() ?? Number.NEGATIVE_INFINITY
    const sb = state.servedAt.get(b)?.getTime() ?? Number.NEGATIVE_INFINITY
    if (sa !== sb) return sa - sb
    return a < b ? -1 : a > b ? 1 : 0
  })

  const orgTaken = new Map<string, number>()
  const groupTaken = new Map<string, number>()
  const picked: FairCandidate[] = []

  for (let progress = true; progress && general + reserved > 0; ) {
    progress = false
    for (const orgId of order) {
      if (general + reserved <= 0) break
      const queue = byOrg.get(orgId) as FairCandidate[]
      const already = (state.orgInFlight.get(orgId) ?? 0) + (orgTaken.get(orgId) ?? 0)
      if (already >= state.perOrgMax) continue

      /*
       * Within the organization, the group (session) with the least in flight
       * first, then queue order: five sessions holding their slots used to
       * keep a sixth waiting until one of them let go.
       */
      const load = (c: FairCandidate) =>
        c.groupId
          ? (state.groupInFlight?.get(c.groupId) ?? 0) + (groupTaken.get(c.groupId) ?? 0)
          : 0
      let index = -1
      for (let i = 0; i < queue.length; i++) {
        const c = queue[i] as FairCandidate
        if (c.groupId && state.perGroupMax !== undefined && load(c) >= state.perGroupMax) continue
        if (index < 0 || load(c) < load(queue[index] as FairCandidate)) index = i
      }
      if (index < 0) continue
      const chosen = queue[index] as FairCandidate

      if (general > 0) {
        general -= 1
      } else if (already === 0) {
        // The reserve: for an organization with nothing in flight anywhere.
        reserved -= 1
      } else if (chosen.groupId && load(chosen) === 0 && reserved > Math.ceil(state.reserve / 2)) {
        // A session with nothing in flight may use the reserve too, but never
        // its last half: that stays for organizations with nothing in flight.
        reserved -= 1
      } else {
        continue
      }

      const [candidate] = queue.splice(index, 1) as [FairCandidate]
      picked.push(candidate)
      orgTaken.set(orgId, (orgTaken.get(orgId) ?? 0) + 1)
      if (candidate.groupId) {
        groupTaken.set(candidate.groupId, (groupTaken.get(candidate.groupId) ?? 0) + 1)
      }
      progress = true
    }
  }
  return picked
}

/** Slots of `capacity` that a share in [0, 1] stands for, at least one. */
export function shareOf(capacity: number, share: number): number {
  return Math.max(1, Math.ceil(capacity * share))
}
