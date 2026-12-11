import { randomUUID } from 'node:crypto'
import type Redis from 'ioredis'
import { z } from 'zod'
import type { ManagerLogger } from '../sessions/manager'
import type { ClusterSigner } from './signing'

export type SessionCommand = 'stop' | 'logout' | 'pairing-code' | 'engine'

export interface CommandRequest {
  id: string
  command: SessionCommand
  sessionId: string
  orgId: string
  payload?: Record<string, unknown>
}

export interface CommandResult {
  ok: boolean
  result?: unknown
  error?: string
}

const jid = z.string().min(3).max(200)

/**
 * What a command may carry, checked after the seal: even a validly signed
 * message only reaches the handler in a shape the handler expects.
 */
const commandSchema = z.discriminatedUnion('command', [
  z.object({ command: z.literal('stop'), orgId: z.string().uuid() }),
  z.object({ command: z.literal('logout'), orgId: z.string().uuid() }),
  z.object({
    command: z.literal('pairing-code'),
    orgId: z.string().uuid(),
    payload: z.object({ phoneNumber: z.string().regex(/^\d{6,20}$/) }),
  }),
  z.object({
    command: z.literal('engine'),
    orgId: z.string().uuid(),
    payload: z.discriminatedUnion('op', [
      z.object({ op: z.literal('checkNumbers'), phones: z.array(z.string().max(32)).max(50) }),
      z.object({ op: z.literal('profilePicture'), jid }),
      z.object({ op: z.literal('listGroups') }),
      z.object({
        op: z.literal('markRead'),
        keys: z
          .array(
            z.object({
              chatId: jid,
              id: z.string().min(1).max(200),
              fromMe: z.boolean(),
              participant: jid.optional(),
            }),
          )
          .max(100),
      }),
      z.object({ op: z.literal('resolvePhone'), jid }),
      z.object({ op: z.literal('refreshMedia'), descriptor: z.string().max(64 * 1024) }),
    ]),
  }),
])

/** How long a sealed command or reply stays acceptable. */
const MESSAGE_WINDOW_MS = 30_000

export type CommandHandler = (request: CommandRequest) => Promise<unknown>

export interface CommandBusDeps {
  publisher: Redis
  /** Dedicated connection: in subscribe mode ioredis refuses normal commands. */
  subscriber: Redis
  nodeId: string
  logger: ManagerLogger
  /** Seals what goes out and checks what comes in. */
  signer: ClusterSigner
  timeoutMs?: number
}

/**
 * Routes commands to the node that holds the session.
 *
 * Stopping, logging out or asking for a pairing code all need the live socket,
 * which exists in exactly one process. Without routing, these operations would
 * fail seemingly at random — working or not depending on whether the balancer
 * happened to pick the right replica.
 *
 * The pattern is request-reply over pub/sub, with a timeout. If the owner does
 * not answer, the caller gets a clear error instead of silence.
 */
export class CommandBus {
  private readonly timeoutMs: number
  /** Channels subscribed right now, with their handlers. */
  private readonly routes = new Map<string, (message: string) => void>()
  /**
   * One handler per session.
   *
   * Keeping a single one for all of them would be a silent, serious bug: with
   * several sessions on this node, the last `claim` would win and a `logout`
   * meant for one session would run against another.
   */
  private readonly handlers = new Map<string, CommandHandler>()
  /** Command ids already run, so a captured message cannot be replayed in its window. */
  private readonly seen = new Map<string, number>()
  private started = false

  constructor(private readonly deps: CommandBusDeps) {
    this.timeoutMs = deps.timeoutMs ?? 10_000
  }

  /**
   * One subscribe connection multiplexes every channel, so per-channel routing
   * lives here instead of opening one connection per session.
   */
  private ensureStarted(): void {
    if (this.started) return
    this.started = true

    this.deps.subscriber.on('message', (channel: string, message: string) => {
      const route = this.routes.get(channel)
      if (route) route(message)
    })
  }

  /** Starts serving commands for this session. Called on acquiring the lease. */
  async claim(sessionId: string, handler: CommandHandler): Promise<void> {
    this.ensureStarted()
    this.handlers.set(sessionId, handler)

    const channel = commandChannel(sessionId)
    // The session is the channel's, never the one the message claims.
    this.routes.set(channel, (message) => {
      void this.execute(sessionId, message)
    })

    await this.deps.subscriber.subscribe(channel)
  }

  /** Stops serving. Called on releasing the lease. */
  async unclaim(sessionId: string): Promise<void> {
    const channel = commandChannel(sessionId)
    this.routes.delete(channel)
    this.handlers.delete(sessionId)

    try {
      await this.deps.subscriber.unsubscribe(channel)
    } catch (error) {
      this.deps.logger.warn({ err: error, sessionId }, 'failed to unsubscribe from command channel')
    }
  }

  private async execute(sessionId: string, raw: string): Promise<void> {
    const opened = this.deps.signer.open(raw, {
      kind: 'command',
      sessionId,
      maxAgeMs: MESSAGE_WINDOW_MS,
    })
    if (!opened) {
      this.deps.logger.warn({ sessionId }, 'refused a command without a valid cluster signature')
      return
    }
    if (!this.remember(opened.id)) return

    /*
     * Addressed to the node the sender saw as owner. A sealed command captured
     * from Redis used to run again on another replica, once the session had
     * moved there, within the window.
     */
    const to = (opened.body as { to?: unknown } | null)?.to
    if (to !== undefined && to !== this.deps.nodeId) {
      this.deps.logger.warn({ sessionId }, 'refused a command addressed to another node')
      return
    }

    /*
     * And run once in the whole cluster, not once per process: the id is
     * claimed in Redis for the life of the window. A replay on any node finds
     * it taken.
     */
    const first = await this.deps.publisher
      .set(`awah:cmdseen:${opened.id}`, this.deps.nodeId, 'PX', MESSAGE_WINDOW_MS * 2, 'NX')
      .catch(() => null)
    if (first !== 'OK') {
      this.deps.logger.warn({ sessionId }, 'refused a command that already ran')
      return
    }

    const parsed = commandSchema.safeParse(opened.body)
    if (!parsed.success) {
      this.deps.logger.warn({ sessionId }, 'refused a malformed command')
      return
    }

    const handler = this.handlers.get(sessionId)
    if (!handler) return

    const request: CommandRequest = {
      id: opened.id,
      sessionId,
      ...(parsed.data as Omit<CommandRequest, 'id' | 'sessionId'>),
    }

    let response: CommandResult
    try {
      response = { ok: true, result: await handler(request) }
    } catch (error) {
      response = { ok: false, error: error instanceof Error ? error.message : String(error) }
    }

    // The reply names the command it answers and the node that ran it.
    await this.deps.publisher.publish(
      replyChannel(opened.id),
      this.deps.signer.seal('reply', sessionId, {
        requestId: opened.id,
        nodeId: this.deps.nodeId,
        response,
      }),
    )
  }

  /** False when the id was already seen inside the window. */
  private remember(id: string): boolean {
    const now = Date.now()
    for (const [seenId, at] of this.seen) {
      if (now - at > MESSAGE_WINDOW_MS * 2) this.seen.delete(seenId)
    }
    if (this.seen.has(id)) return false
    this.seen.set(id, now)
    return true
  }

  /**
   * Sends the command to the owner and waits for the reply.
   *
   * Subscribing to the reply channel happens before publishing — the other way
   * round, the reply could arrive before anyone was listening for it, and the
   * command would look like it timed out even though it worked.
   */
  async send(input: {
    sessionId: string
    orgId: string
    command: SessionCommand
    payload?: Record<string, unknown>
    /**
     * The node the lease names as owner. A reply from any other node is
     * ignored, so even a valid seal from a replica that lost the session
     * cannot answer for it.
     */
    ownerNodeId?: string
  }): Promise<CommandResult> {
    this.ensureStarted()

    const id = randomUUID()
    const channel = replyChannel(id)
    const sealed = this.deps.signer.seal(
      'command',
      input.sessionId,
      {
        command: input.command,
        orgId: input.orgId,
        ...(input.ownerNodeId ? { to: input.ownerNodeId } : {}),
        ...(input.payload ? { payload: input.payload } : {}),
      },
      id,
    )

    return new Promise<CommandResult>((resolve) => {
      const finish = (result: CommandResult) => {
        clearTimeout(timer)
        this.routes.delete(channel)
        void this.deps.subscriber.unsubscribe(channel).catch(() => {})
        resolve(result)
      }

      const timer = setTimeout(() => {
        finish({
          ok: false,
          error: `The node holding the session did not respond within ${this.timeoutMs}ms.`,
        })
      }, this.timeoutMs)

      this.routes.set(channel, (message) => {
        const opened = this.deps.signer.open(message, {
          kind: 'reply',
          sessionId: input.sessionId,
          maxAgeMs: MESSAGE_WINDOW_MS,
        })
        const reply = opened?.body as
          | { requestId?: unknown; nodeId?: unknown; response?: CommandResult }
          | undefined
        // Anything unsigned, for another command, or from a node that is not
        // the owner is not an answer: keep waiting for the real one.
        if (!reply || reply.requestId !== id || !reply.response) return
        if (input.ownerNodeId && reply.nodeId !== input.ownerNodeId) return
        finish(reply.response)
      })

      void this.deps.subscriber
        .subscribe(channel)
        .then(() => this.deps.publisher.publish(commandChannel(input.sessionId), sealed))
        .catch((error) => {
          finish({ ok: false, error: error instanceof Error ? error.message : String(error) })
        })
    })
  }

  async close(): Promise<void> {
    this.routes.clear()
    this.handlers.clear()
  }
}

function commandChannel(sessionId: string): string {
  return `awah:cmd:${sessionId}`
}

/** Derived from the command id, never taken from the message. */
function replyChannel(id: string): string {
  return `awah:reply:${id}`
}
