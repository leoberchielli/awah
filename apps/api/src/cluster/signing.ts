import { createHmac, hkdfSync, randomUUID, timingSafeEqual } from 'node:crypto'

/**
 * Integrity for what the replicas exchange through Redis.
 *
 * The command bus and the QR cache used to trust whatever was in Redis: any
 * client that could PUBLISH ran `logout` on any session, asked for a pairing
 * code for its own phone, or answered a command before the real owner did; any
 * client that could SET swapped the pairing QR for one of its own, so the
 * operator would scan it and link the attacker's device to the number.
 *
 * Every value now travels sealed with an HMAC under a key only the replicas
 * hold: `CLUSTER_SECRET` when set, otherwise derived from `ENCRYPTION_KEY`
 * with HKDF — never the encryption key itself. The seal covers the kind of
 * message, the session it is about, a unique id and the time it was made, so a
 * value cannot be moved to another session, read as another kind, or replayed
 * after its window.
 */
export class ClusterSigner {
  private readonly key: Buffer

  constructor(secret: Buffer) {
    this.key = Buffer.from(hkdfSync('sha256', secret, Buffer.alloc(0), 'awah:cluster:v1', 32))
  }

  static fromEnv(env: { ENCRYPTION_KEY: string; CLUSTER_SECRET?: string }): ClusterSigner {
    return new ClusterSigner(
      env.CLUSTER_SECRET
        ? Buffer.from(env.CLUSTER_SECRET, 'utf8')
        : Buffer.from(env.ENCRYPTION_KEY, 'base64'),
    )
  }

  private mac(payload: string): Buffer {
    return createHmac('sha256', this.key).update(payload).digest()
  }

  seal(kind: string, sessionId: string, body: unknown, id: string = randomUUID()): string {
    const payload = JSON.stringify({ kind, sessionId, id, ts: Date.now(), body })
    return JSON.stringify({ p: payload, m: this.mac(payload).toString('base64') })
  }

  /**
   * The body, when the seal is ours, for this kind and session, and recent.
   * Anything else is null — the caller treats it as if nothing had arrived.
   */
  open(
    raw: string | null,
    expected: { kind: string; sessionId: string; maxAgeMs: number },
  ): { id: string; ts: number; body: unknown } | null {
    if (!raw) return null
    let envelope: { p?: unknown; m?: unknown }
    try {
      envelope = JSON.parse(raw)
    } catch {
      return null
    }
    if (typeof envelope.p !== 'string' || typeof envelope.m !== 'string') return null

    const given = Buffer.from(envelope.m, 'base64')
    const actual = this.mac(envelope.p)
    if (given.length !== actual.length || !timingSafeEqual(given, actual)) return null

    const sealed = JSON.parse(envelope.p) as {
      kind: string
      sessionId: string
      id: string
      ts: number
      body: unknown
    }
    if (sealed.kind !== expected.kind || sealed.sessionId !== expected.sessionId) return null
    const age = Date.now() - sealed.ts
    // A little tolerance for clocks that disagree in the other direction.
    if (!Number.isFinite(age) || age > expected.maxAgeMs || age < -5_000) return null
    return { id: sealed.id, ts: sealed.ts, body: sealed.body }
  }
}
