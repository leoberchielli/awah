import { describe, expect, it } from 'vitest'
import { type FairCandidate, pickFair, shareOf } from '../src/lib/fair-claim'

/**
 * A node with the production defaults (50 send slots, a fifth per
 * organization, a fifth in reserve) whose claimed items never finish — the
 * worst case, a media.url or receiver that hangs. Each cycle claims at most a
 * batch; organizations arrive when the scenario says.
 */
function node(capacity = 50, batch = 25) {
  const perOrgMax = shareOf(capacity, 0.2)
  const reserve = shareOf(capacity, 0.2)
  const waiting: FairCandidate[] = []
  const inFlight = new Map<string, number>()
  const servedAt = new Map<string, Date>()
  let clock = 0
  let seq = 0

  return {
    queue(orgId: string, items: number) {
      for (let i = 0; i < items; i++) {
        waiting.push({ id: `${orgId}-${seq++}`, orgId, at: new Date(clock * 1000 + seq) })
      }
    },
    cycle(): FairCandidate[] {
      clock += 1
      const local = [...inFlight.values()].reduce((a, b) => a + b, 0)
      const picked = pickFair(waiting, {
        capacity,
        localInFlight: local,
        reserve,
        perOrgMax,
        orgInFlight: inFlight,
        servedAt,
        limit: batch,
      })
      for (const item of picked) {
        waiting.splice(waiting.indexOf(item), 1)
        inFlight.set(item.orgId, (inFlight.get(item.orgId) ?? 0) + 1)
        servedAt.set(item.orgId, new Date(clock * 1000))
      }
      return picked
    },
    finishOne(orgId: string) {
      inFlight.set(orgId, (inFlight.get(orgId) ?? 1) - 1)
    },
    inFlightTotal: () => [...inFlight.values()].reduce((a, b) => a + b, 0),
    inFlight: (orgId: string) => inFlight.get(orgId) ?? 0,
  }
}

const servesNewcomerInOneCycle = (n: ReturnType<typeof node>) => {
  for (let i = 0; i < 10; i++) n.cycle()
  n.queue('victim', 1)
  return n.cycle().some((item) => item.orgId === 'victim')
}

describe('fair claim', () => {
  it('one organization holds at most its fifth', () => {
    const n = node()
    n.queue('a', 60)
    expect(servesNewcomerInOneCycle(n)).toBe(true)
    expect(n.inFlight('a')).toBe(10)
  })

  /** The retest's 25 + 24 + 1: shares were fixed at each organization's arrival. */
  it('three organizations arriving one after another leave room', () => {
    const n = node()
    n.queue('a', 60)
    n.cycle()
    n.cycle()
    n.queue('b', 60)
    n.cycle()
    n.cycle()
    n.queue('c', 60)
    expect(servesNewcomerInOneCycle(n)).toBe(true)
  })

  it.each([25, 49])('%i organizations with two items each leave room', (orgs) => {
    const n = node()
    for (let i = 0; i < orgs; i++) n.queue(`org${i}`, 2)
    expect(servesNewcomerInOneCycle(n)).toBe(true)
  })

  /**
   * Fifty organizations with one item each in fifty slots is the arithmetic
   * limit of any slot scheme: there is no slot left. The newcomer then takes
   * the first slot that frees, ahead of every organization already served.
   */
  it('with as many organizations as slots, the newcomer gets the first freed slot', () => {
    const n = node()
    for (let i = 0; i < 50; i++) n.queue(`org${i}`, 2)
    for (let i = 0; i < 10; i++) n.cycle()
    expect(n.inFlightTotal()).toBe(50)
    n.queue('victim', 1)
    expect(n.cycle()).toEqual([])
    n.finishOne('org7')
    expect(n.cycle().map((item) => item.orgId)).toEqual(['victim'])
  })

  it('an organization alone still uses its whole share', () => {
    const n = node()
    n.queue('solo', 100)
    n.cycle()
    expect(n.inFlight('solo')).toBe(10)
  })
})

describe('fair claim order', () => {
  const base = {
    capacity: 10,
    localInFlight: 0,
    reserve: 0,
    perOrgMax: 10,
    servedAt: new Map<string, Date>(),
    limit: 1,
  }
  const item = (orgId: string, at: number, attempts = 0): FairCandidate => ({
    id: `${orgId}-${at}-${attempts}`,
    orgId,
    at: new Date(at),
    attempts,
  })

  /** Never having been served used to beat having less in flight. */
  it('an organization with less in flight goes before first-timers with more', () => {
    const picked = pickFair([item('fresh', 1), item('victim', 2)], {
      ...base,
      orgInFlight: new Map([
        ['victim', 1],
        ['fresh', 2],
      ]),
      servedAt: new Map([['victim', new Date(5)]]),
    })
    expect(picked.map((c) => c.orgId)).toEqual(['victim'])
  })

  /** The victim's own old retry was taken before its new message. */
  it('a fresh item goes before the same organization’s retry', () => {
    const picked = pickFair([item('victim', 1, 3), item('victim', 2)], {
      ...base,
      orgInFlight: new Map(),
    })
    expect(picked.map((c) => c.attempts)).toEqual([0])
  })
})

describe('a new session of a busy organization', () => {
  it('may use the reserve, but never its last half', () => {
    const items: FairCandidate[] = Array.from({ length: 8 }, (_, i) => ({
      id: `s${i}`,
      orgId: 'icsis',
      groupId: `session-${i}`,
      at: new Date(i),
    }))
    const picked = pickFair(items, {
      capacity: 50,
      localInFlight: 40,
      reserve: 10,
      perOrgMax: 50,
      perGroupMax: 10,
      orgInFlight: new Map([['icsis', 40]]),
      groupInFlight: new Map(),
      servedAt: new Map(),
      limit: 25,
    })
    // Ten reserved slots: five for new sessions, five kept for new organizations.
    expect(picked).toHaveLength(5)
  })
})
