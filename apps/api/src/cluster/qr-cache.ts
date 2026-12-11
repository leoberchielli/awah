import type Redis from 'ioredis'
import type { ClusterSigner } from './signing'

/**
 * Pairing QR shared across replicas.
 *
 * The QR is born in the memory of the node that holds the session, but the
 * request that goes looking for it can land on any other one. Routing the
 * request to the owner would solve it; publishing to a common place is simpler
 * and faster, and the data is ephemeral by nature — WhatsApp swaps the code
 * every few seconds, so a stale cache is not a problem to avoid, it is the
 * expected behavior.
 *
 * The short TTL makes sure the QR of an already-paired session is not still
 * available after it stopped being valid.
 *
 * The value is sealed (`ClusterSigner`). Unsealed, anyone who could write to
 * Redis kept replacing it with the QR of their own companion device: the
 * operator scanned what the panel showed and linked the attacker to the
 * number, with every message after that readable and sendable by them.
 */
export class QrCache {
  constructor(
    private readonly redis: Redis,
    private readonly signer: ClusterSigner,
    private readonly ttlSeconds = 90,
  ) {}

  private key(sessionId: string): string {
    return `awah:qr:${sessionId}`
  }

  async publish(sessionId: string, qr: string): Promise<void> {
    await this.redis.set(
      this.key(sessionId),
      this.signer.seal('qr', sessionId, { qr }),
      'EX',
      this.ttlSeconds,
    )
  }

  /** Null when there is no QR, or when what is there was not sealed by a replica. */
  async read(sessionId: string): Promise<string | null> {
    const opened = this.signer.open(await this.redis.get(this.key(sessionId)), {
      kind: 'qr',
      sessionId,
      maxAgeMs: this.ttlSeconds * 1000,
    })
    const qr = (opened?.body as { qr?: unknown } | undefined)?.qr
    return typeof qr === 'string' ? qr : null
  }

  /** Called on pairing or shutting down: the code stopped being valid. */
  async clear(sessionId: string): Promise<void> {
    await this.redis.del(this.key(sessionId))
  }
}
