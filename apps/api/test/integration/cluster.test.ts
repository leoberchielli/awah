import { randomUUID } from 'node:crypto'
import Redis from 'ioredis'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { CommandBus } from '../../src/cluster/commands'
import { SessionLease } from '../../src/cluster/lease'
import { QrCache } from '../../src/cluster/qr-cache'
import { ClusterSigner } from '../../src/cluster/signing'
import type { ManagerLogger } from '../../src/sessions/manager'

const hasInfra = Boolean(process.env.REDIS_URL)

const silent: ManagerLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
}

/** The replicas share a key; whoever only has Redis does not. */
const signer = new ClusterSigner(Buffer.alloc(32, 9))
const outsider = new ClusterSigner(Buffer.alloc(32, 1))

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe.skipIf(!hasInfra)('cluster', () => {
  let redis: Redis
  let sessionId: string

  beforeAll(() => {
    redis = new Redis(process.env.REDIS_URL as string)
  })

  afterAll(async () => {
    await redis?.quit()
  })

  beforeEach(() => {
    sessionId = randomUUID()
  })

  describe('session ownership', () => {
    /**
     * The cluster's central guarantee. Two replicas with the same auth state
     * open two sockets to the same number, and WhatsApp knocks both offline in
     * turn with 440.
     */
    it('only one node wins ownership', async () => {
      const nodeA = new SessionLease(redis, 'awah-1')
      const nodeB = new SessionLease(redis, 'awah-2')

      const [wonA, wonB] = await Promise.all([nodeA.acquire(sessionId), nodeB.acquire(sessionId)])

      expect([wonA, wonB].filter(Boolean)).toHaveLength(1)
      await nodeA.release(sessionId)
      await nodeB.release(sessionId)
    })

    it('identifies the owner', async () => {
      const nodeA = new SessionLease(redis, 'awah-1')
      await nodeA.acquire(sessionId)

      expect(await nodeA.owner(sessionId)).toBe('awah-1')
      expect(await nodeA.isMine(sessionId)).toBe(true)

      const nodeB = new SessionLease(redis, 'awah-2')
      expect(await nodeB.isMine(sessionId)).toBe(false)

      await nodeA.release(sessionId)
    })

    it('renews ownership for the node that owns it', async () => {
      const nodeA = new SessionLease(redis, 'awah-1', { ttlMs: 3000 })
      await nodeA.acquire(sessionId)

      expect(await nodeA.renew(sessionId)).toBe(true)
      await nodeA.release(sessionId)
    })

    /**
     * The Lua compare-and-swap exists for this: without it, a node that lost
     * ownership could extend someone else's with a blind PEXPIRE.
     */
    it("does not let a node renew someone else's ownership", async () => {
      const nodeA = new SessionLease(redis, 'awah-1')
      const nodeB = new SessionLease(redis, 'awah-2')

      await nodeA.acquire(sessionId)
      expect(await nodeB.renew(sessionId)).toBe(false)
      // A's ownership is still intact.
      expect(await nodeA.owner(sessionId)).toBe('awah-1')

      await nodeA.release(sessionId)
    })

    it("does not let a node release someone else's ownership", async () => {
      const nodeA = new SessionLease(redis, 'awah-1')
      const nodeB = new SessionLease(redis, 'awah-2')

      await nodeA.acquire(sessionId)
      await nodeB.release(sessionId)

      expect(await nodeA.owner(sessionId)).toBe('awah-1')
      await nodeA.release(sessionId)
    })

    /** This is what makes failover possible with no coordinator and no election. */
    it('ownership expires on its own when nobody renews it', async () => {
      const ephemeral = new SessionLease(redis, 'awah-morto', { ttlMs: 3000 })
      await ephemeral.acquire(sessionId)
      expect(await ephemeral.owner(sessionId)).toBe('awah-morto')

      await sleep(3200)

      expect(await ephemeral.owner(sessionId)).toBeNull()
      // And another node can take over.
      const survivor = new SessionLease(redis, 'awah-2')
      expect(await survivor.acquire(sessionId)).toBe(true)
      await survivor.release(sessionId)
    })

    it('queries ownership of several sessions at once', async () => {
      const nodeA = new SessionLease(redis, 'awah-1')
      const withOwner = randomUUID()
      const withoutOwner = randomUUID()

      await nodeA.acquire(withOwner)
      const owners = await nodeA.owners([withOwner, withoutOwner])

      expect(owners.get(withOwner)).toBe('awah-1')
      expect(owners.has(withoutOwner)).toBe(false)

      await nodeA.release(withOwner)
    })

    it('an empty list never reaches Redis', async () => {
      const nodeA = new SessionLease(redis, 'awah-1')
      expect((await nodeA.owners([])).size).toBe(0)
    })
  })

  describe('shared QR', () => {
    it('what one node publishes, another reads', async () => {
      const fromOwner = new QrCache(redis, signer)
      const deOutroNo = new QrCache(redis, signer)

      await fromOwner.publish(sessionId, '2@pairing-code')
      expect(await deOutroNo.read(sessionId)).toBe('2@pairing-code')

      await fromOwner.clear(sessionId)
      expect(await deOutroNo.read(sessionId)).toBeNull()
    })

    /**
     * Whoever writes to Redis used to be able to put the QR of their own
     * companion device on the operator's screen. An unsealed value, or one
     * sealed with another key, is no QR at all.
     */
    it('ignores a QR that a replica did not seal', async () => {
      const cache = new QrCache(redis, signer)
      await redis.set(`awah:qr:${sessionId}`, '2@attacker-qr', 'EX', 60)
      expect(await cache.read(sessionId)).toBeNull()

      await redis.set(
        `awah:qr:${sessionId}`,
        outsider.seal('qr', sessionId, { qr: '2@x' }),
        'EX',
        60,
      )
      expect(await cache.read(sessionId)).toBeNull()

      // Sealed for another session: not this one's either.
      await redis.set(
        `awah:qr:${sessionId}`,
        signer.seal('qr', randomUUID(), { qr: '2@x' }),
        'EX',
        60,
      )
      expect(await cache.read(sessionId)).toBeNull()
    })

    it('a session with no pairing under way has no QR', async () => {
      expect(await new QrCache(redis, signer).read(randomUUID())).toBeNull()
    })
  })

  describe('command routing', () => {
    let publisher: Redis
    let ownerSubscriber: Redis
    let senderSubscriber: Redis
    let owner: CommandBus
    let sender: CommandBus

    beforeAll(async () => {
      publisher = redis.duplicate()
      ownerSubscriber = redis.duplicate()
      senderSubscriber = redis.duplicate()

      /**
       * ioredis connects lazily. In production the connections come up at boot,
       * long before the first command; here they are born the millisecond
       * before the test, and without this warm-up the first exchange races the
       * handshake.
       */
      await Promise.all([publisher.ping(), ownerSubscriber.ping(), senderSubscriber.ping()])

      owner = new CommandBus({
        publisher,
        subscriber: ownerSubscriber,
        nodeId: 'awah-owner',
        logger: silent,
        signer,
      })
      sender = new CommandBus({
        publisher,
        subscriber: senderSubscriber,
        nodeId: 'awah-emissor',
        logger: silent,
        signer,
        timeoutMs: 2000,
      })
    })

    afterAll(async () => {
      await owner?.close()
      await sender?.close()
      await Promise.allSettled([
        publisher?.quit(),
        ownerSubscriber?.quit(),
        senderSubscriber?.quit(),
      ])
    })

    /**
     * Without this, stopping a session would work or not depending on which
     * replica the load balancer picked — intermittent behaviour nobody can debug.
     */
    it('delivers the command to the owner and returns the result', async () => {
      await owner.claim(sessionId, async (request) => ({
        executed: request.command,
        to: request.sessionId,
      }))

      const response = await sender.send({
        sessionId,
        orgId: randomUUID(),
        command: 'stop',
      })

      expect(response.ok).toBe(true)
      expect(response.result).toEqual({ executed: 'stop', to: sessionId })

      await owner.unclaim(sessionId)
    })

    it('carries the payload along', async () => {
      await owner.claim(sessionId, async (request) => ({
        received: request.payload?.phoneNumber,
      }))

      const response = await sender.send({
        sessionId,
        orgId: randomUUID(),
        command: 'pairing-code',
        payload: { phoneNumber: '5511999999999' },
      })

      expect(response.result).toEqual({ received: '5511999999999' })
      await owner.unclaim(sessionId)
    })

    it("propagates the owner's failure instead of swallowing it", async () => {
      await owner.claim(sessionId, async () => {
        throw new Error('session was already stopped')
      })

      const response = await sender.send({ sessionId, orgId: randomUUID(), command: 'stop' })

      expect(response.ok).toBe(false)
      expect(response.error).toContain('already stopped')

      await owner.unclaim(sessionId)
    })

    /** A dead node must not leave the caller waiting forever. */
    it('returns a timeout error when nobody answers', async () => {
      const response = await sender.send({
        sessionId: randomUUID(),
        orgId: randomUUID(),
        command: 'stop',
      })

      expect(response.ok).toBe(false)
      expect(response.error).toMatch(/did not respond/i)
    })

    /**
     * Anyone who can PUBLISH used to run `logout` on any session. A command
     * that is not sealed with the cluster key never reaches the handler.
     */
    it('runs nothing that arrives unsigned or signed with another key', async () => {
      let ran = 0
      await owner.claim(sessionId, async () => {
        ran++
        return { ok: true }
      })

      const forged = { id: randomUUID(), command: 'logout', sessionId, orgId: randomUUID() }
      await publisher.publish(`awah:cmd:${sessionId}`, JSON.stringify(forged))
      await publisher.publish(
        `awah:cmd:${sessionId}`,
        outsider.seal('command', sessionId, { command: 'logout', orgId: randomUUID() }),
      )
      await sleep(200)

      expect(ran).toBe(0)
      await owner.unclaim(sessionId)
    })

    it('a captured command cannot be replayed', async () => {
      let ran = 0
      await owner.claim(sessionId, async () => {
        ran++
        return { ok: true }
      })

      const sealed = signer.seal('command', sessionId, { command: 'stop', orgId: randomUUID() })
      await publisher.publish(`awah:cmd:${sessionId}`, sealed)
      await publisher.publish(`awah:cmd:${sessionId}`, sealed)
      await sleep(200)

      expect(ran).toBe(1)
      await owner.unclaim(sessionId)
    })

    /**
     * The window is per cluster, not per process: a command captured from
     * Redis used to run again on the node that took the session over.
     */
    it('a captured command does not run again on another node', async () => {
      const otherSubscriber = redis.duplicate()
      await otherSubscriber.ping()
      const other = new CommandBus({
        publisher,
        subscriber: otherSubscriber,
        nodeId: 'awah-other',
        logger: silent,
        signer,
      })
      let ranHere = 0
      let ranThere = 0
      await owner.claim(sessionId, async () => {
        ranHere++
        return { ok: true }
      })
      const sealed = signer.seal('command', sessionId, { command: 'stop', orgId: randomUUID() })
      await publisher.publish(`awah:cmd:${sessionId}`, sealed)
      await sleep(150)
      await owner.unclaim(sessionId)

      // The session moved; the same sealed message is published again.
      await other.claim(sessionId, async () => {
        ranThere++
        return { ok: true }
      })
      await publisher.publish(`awah:cmd:${sessionId}`, sealed)
      await sleep(150)

      expect([ranHere, ranThere]).toEqual([1, 0])
      await other.unclaim(sessionId)
      await other.close()
      await otherSubscriber.quit()
    })

    it('a command addressed to one node is not run by another', async () => {
      let ran = 0
      await owner.claim(sessionId, async () => {
        ran++
        return { ok: true }
      })
      await publisher.publish(
        `awah:cmd:${sessionId}`,
        signer.seal('command', sessionId, {
          command: 'stop',
          orgId: randomUUID(),
          to: 'awah-somewhere-else',
        }),
      )
      await sleep(150)
      expect(ran).toBe(0)
      await owner.unclaim(sessionId)
    })

    it('refuses a signed command in a shape the handler does not expect', async () => {
      let ran = 0
      await owner.claim(sessionId, async () => {
        ran++
        return { ok: true }
      })

      await publisher.publish(
        `awah:cmd:${sessionId}`,
        signer.seal('command', sessionId, {
          command: 'engine',
          orgId: randomUUID(),
          payload: { op: 'deleteEverything' },
        }),
      )
      await sleep(200)

      expect(ran).toBe(0)
      await owner.unclaim(sessionId)
    })

    /** A forged reply, published before the owner's, used to be what the API returned. */
    it('ignores a reply that is unsigned or from a node that is not the owner', async () => {
      await owner.claim(sessionId, async () => {
        await sleep(150)
        return { from: 'owner' }
      })

      const pending = sender.send({
        sessionId,
        orgId: randomUUID(),
        command: 'stop',
        ownerNodeId: 'awah-owner',
      })
      // Answer first, while the owner is still working: unsigned, then signed
      // by a replica the lease does not name.
      await sleep(30)
      const channels = (await redis.pubsub('CHANNELS', 'awah:reply:*')) as string[]
      for (const channel of channels) {
        const id = channel.slice('awah:reply:'.length)
        await publisher.publish(channel, JSON.stringify({ ok: true, result: { from: 'forged' } }))
        await publisher.publish(
          channel,
          signer.seal('reply', sessionId, {
            requestId: id,
            nodeId: 'awah-impostor',
            response: { ok: true, result: { from: 'impostor' } },
          }),
        )
      }

      const response = await pending
      expect(response.result).toEqual({ from: 'owner' })

      await owner.unclaim(sessionId)
    })

    it('stops answering after releasing the session', async () => {
      await owner.claim(sessionId, async () => ({ ok: true }))
      await owner.unclaim(sessionId)

      const response = await sender.send({ sessionId, orgId: randomUUID(), command: 'stop' })
      expect(response.ok).toBe(false)
    })
  })
})
