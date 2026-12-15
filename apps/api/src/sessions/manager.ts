import { type Database, eq, type SessionStatus, schema } from '@awah/db'
import pino from 'pino'
import type { CommandBus } from '../cluster/commands'
import type { SessionLease } from '../cluster/lease'
import type { QrCache } from '../cluster/qr-cache'
import { BaileysAdapter } from '../engines/baileys/adapter'
import { usePostgresAuthState } from '../engines/baileys/auth-state'
import { CloudApiAdapter } from '../engines/cloud-api/adapter'
import { clearCloudApiCredentials, loadCloudApiCredentials } from '../engines/cloud-api/credentials'
import { reconnectDelayMs } from '../engines/disconnect'
import { SimulatorAdapter } from '../engines/simulator/adapter'
import {
  DEFAULT_SCENARIO,
  type Scenario,
  scenarioForSessionName,
  scenarioFromConfig,
} from '../engines/simulator/scenario'
import type { EngineAdapter, EngineEvent, MessageKeyRef } from '../engines/types'

import { badRequest, conflict, notFound } from '../lib/errors'
import { SessionRepository } from '../repos/sessions'

/**
 * The protocol requires the socket to be recreated right after pairing, and
 * signals that with 515. It is not a failure: treating it as one would make the
 * first connection of every new session sit through exponential backoff for no
 * reason.
 */
const RESTART_REQUIRED = 515
const RESTART_DELAY_MS = 750

/**
 * The minimal logging surface the manager needs. It takes either the Fastify
 * logger or a bare pino, without the manager depending on either one — the
 * Baileys adapter, on the other hand, does need a real pino, and gets one ready
 * made from here.
 */
export interface ManagerLogger {
  info(obj: object, msg?: string): void
  warn(obj: object, msg?: string): void
  error(obj: object, msg?: string): void
}

export interface SessionManagerDeps {
  db: Database
  logger: ManagerLogger
  nodeId: string
  encryptionKey: Buffer
  /** Baileys is very noisy; by default it is kept quiet. */
  engineLogLevel: string
  /** Days of history sync kept by Baileys sessions. */
  historyDays?: number
  maxReconnectAttempts?: number
  lease: SessionLease
  qrCache: QrCache
  commands: CommandBus
  /** Lease renewal interval. It has to be well under the TTL. */
  leaseRenewMs?: number
}

interface RunningSession {
  orgId: string
  adapter: EngineAdapter
  attempts: number
  timer: NodeJS.Timeout | null
  /** Periodic renewal of ownership. */
  leaseTimer: NodeJS.Timeout | null
  /** Last moment the lease was known to be ours: acquired or renewed. */
  leaseConfirmedAt: number
  /** A renewal still waiting on Redis; a hung one does not start another. */
  renewing: boolean
  /** Checks the lease deadline on its own clock, answer from Redis or not. */
  leaseWatch: NodeJS.Timeout | null
  /** Stops automatic reconnection from reviving a session we told to stop. */
  stopping: boolean
  qrAnnounced: boolean
  clearAuth: () => Promise<void>
}

/**
 * Session runtime on this node.
 *
 * Wave 1 assumes a single node: whoever called `start` owns the session for as
 * long as the process lives. Ownership distributed by a Redis lease arrives in
 * wave 4 — the hook points are `ownerNodeId`, already written here, and
 * `shutdown`, which wave 4 extends to release the lease instead of only closing
 * down.
 */
/** Operations routed to the node holding the session (see `engineOpAnywhere`). */
export type EngineOp =
  | { op: 'checkNumbers'; phones: string[] }
  | { op: 'profilePicture'; jid: string }
  | { op: 'listGroups' }
  | { op: 'markRead'; keys: MessageKeyRef[] }
  | { op: 'resolvePhone'; jid: string }
  | { op: 'refreshMedia'; descriptor: string }

export type MessageEventHandler = (
  context: { orgId: string; sessionId: string },
  event: Extract<EngineEvent, { type: 'message.received' | 'message.status' }>,
) => Promise<void>

export type StatusEventHandler = (
  context: { orgId: string; sessionId: string },
  payload: { status: SessionStatus; cause?: string | null; rawCode?: number | null },
) => Promise<void>

export class SessionManager {
  private readonly running = new Map<string, RunningSession>()
  private readonly messageHandlers: MessageEventHandler[] = []
  private readonly statusHandlers: StatusEventHandler[] = []
  private readonly maxAttempts: number
  private readonly leaseRenewMs: number

  constructor(private readonly deps: SessionManagerDeps) {
    this.maxAttempts = deps.maxReconnectAttempts ?? 10
    this.leaseRenewMs = deps.leaseRenewMs ?? 5000
  }

  private repo(orgId: string): SessionRepository {
    return new SessionRepository(this.deps.db, orgId)
  }

  isRunning(sessionId: string): boolean {
    return this.running.has(sessionId)
  }

  /** Sessions alive on this node. The scheduler only fetches work for these. */
  activeSessionIds(): string[] {
    return [...this.running.keys()]
  }

  /** The adapter of a live session, for the scheduler to drive the send. */
  adapterFor(sessionId: string): EngineAdapter | null {
    return this.running.get(sessionId)?.adapter ?? null
  }

  orgOf(sessionId: string): string | null {
    return this.running.get(sessionId)?.orgId ?? null
  }

  /**
   * Registers an observer of message events. This is where inbound persistence
   * and ACK reconciliation hook in without the manager having to know anything
   * about the messaging module.
   */
  onMessageEvent(handler: MessageEventHandler): void {
    this.messageHandlers.push(handler)
  }

  /** Observers of session state changes — used to publish webhooks. */
  onStatusChange(handler: StatusEventHandler): void {
    this.statusHandlers.push(handler)
  }

  /** A broken observer never takes the WhatsApp connection down. */
  private async notifyStatus(
    orgId: string,
    sessionId: string,
    payload: { status: SessionStatus; cause?: string | null; rawCode?: number | null },
  ): Promise<void> {
    if (this.statusHandlers.length === 0) return

    const results = await Promise.allSettled(
      this.statusHandlers.map((handler) => handler({ orgId, sessionId }, payload)),
    )

    for (const result of results) {
      if (result.status === 'rejected') {
        this.deps.logger.error({ err: result.reason, sessionId }, 'status observer failed')
      }
    }
  }

  /**
   * Which simulator scenario this session runs.
   *
   * `config` is not part of `SessionRow` — it is a jsonb bag several areas
   * write into, and putting it in the row every route returns would publish
   * whatever any of them happens to store. One narrow read here costs a
   * statement on a path that is already opening a socket.
   */
  private async simulatorScenario(sessionId: string, name: string): Promise<Partial<Scenario>> {
    const [row] = await this.deps.db
      .select({ config: schema.sessions.config })
      .from(schema.sessions)
      .where(eq(schema.sessions.id, sessionId))
      .limit(1)

    return scenarioFromConfig(row?.config) ?? scenarioForSessionName(name)
  }

  /**
   * The current QR. Reads local memory first and falls back to Redis when the
   * session is pairing on another replica — the pairing request can land on any
   * node.
   */
  async currentQr(orgId: string, sessionId: string): Promise<string | null> {
    const entry = this.running.get(sessionId)
    if (entry) return entry.orgId === orgId ? entry.adapter.currentQr() : null
    // Not running here: only a session of this org may read the shared cache.
    if (!(await this.repo(orgId).findById(sessionId))) return null
    return this.deps.qrCache.read(sessionId)
  }

  /**
   * Starts the session at the operator's request.
   *
   * Writes the intent before trying to connect: if this node dies halfway, the
   * failover on another replica only knows it should take over because
   * `desired_state` was left at 'running'.
   */
  async start(orgId: string, sessionId: string): Promise<void> {
    // Ownership before state: a 409 for another org's session confirmed it exists.
    if (!(await this.repo(orgId).setDesiredState(sessionId, 'running'))) {
      throw notFound('Session not found.')
    }
    if (this.running.has(sessionId)) {
      throw conflict('This session is already running.')
    }

    await this.launch(orgId, sessionId)
  }

  /**
   * Takes over an orphan session. Does not touch `desired_state` — the intent
   * was already 'running', it just needed someone to carry it out.
   */
  async adopt(orgId: string, sessionId: string): Promise<boolean> {
    if (this.running.has(sessionId)) return false

    try {
      await this.launch(orgId, sessionId)
      return true
    } catch (error) {
      this.deps.logger.warn({ err: error, sessionId }, 'could not adopt orphan session')
      return false
    }
  }

  private async launch(orgId: string, sessionId: string): Promise<void> {
    const repo = this.repo(orgId)
    const session = await repo.findById(sessionId)
    if (!session) throw notFound('Session not found.')

    if (
      session.engine !== 'baileys' &&
      session.engine !== 'cloud_api' &&
      session.engine !== 'simulator'
    ) {
      throw badRequest(
        `Engine "${session.engine}" is not implemented yet. Available in this version: baileys, cloud_api.`,
      )
    }

    /**
     * Ownership comes before anything else.
     *
     * Two replicas with the same auth state open two sockets to the same
     * number, and WhatsApp knocks both of them down in turn with 440 — the most
     * confusing symptom this protocol has. The SET NX guarantees that only one
     * node wins, even if they all try in the same millisecond.
     */
    // The lease can only be younger than this: the watchdog's first deadline counts from here.
    const acquiringAt = Date.now()
    if (!(await this.deps.lease.acquire(sessionId))) {
      const owner = await this.deps.lease.owner(sessionId)
      throw conflict(
        `This session is running on node ${owner ?? 'unknown'}. Commands are routed automatically; there is no need to start it again.`,
      )
    }

    const onEvent = (event: EngineEvent) => {
      void this.handleEvent(orgId, sessionId, adapter, event).catch((error) => {
        this.deps.logger.error({ err: error, sessionId }, 'failed to handle engine event')
      })
    }

    let adapter: EngineAdapter
    let clearAuth: () => Promise<void>

    if (session.engine === 'simulator') {
      /*
       * There is no credential and nothing to persist: the scenario comes from
       * `config.scenario` when the session names one, and otherwise from the
       * session's own name — `sim:<scenario>:…` — so a load run is still set up
       * by naming the session. Neither matching anything gets the healthy one.
       */
      const scenario = await this.simulatorScenario(sessionId, session.name)
      adapter = new SimulatorAdapter({ sessionId, onEvent, scenario })
      clearAuth = async () => {}
    } else if (session.engine === 'cloud_api') {
      /**
       * The official engine has no pairing and no socket: the link is the
       * token, and it is configured before the start. With no credentials there
       * is nothing to start.
       */
      const credentials = await loadCloudApiCredentials(
        this.deps.db,
        sessionId,
        this.deps.encryptionKey,
      )
      if (!credentials) {
        await this.deps.lease.release(sessionId)
        throw badRequest(
          'Configure the Cloud API credentials at PUT /v1/sessions/:id/credentials before starting.',
        )
      }

      adapter = new CloudApiAdapter({ sessionId, credentials, onEvent })
      clearAuth = () => clearCloudApiCredentials(this.deps.db, sessionId)
    } else {
      const auth = await usePostgresAuthState({
        db: this.deps.db,
        sessionId,
        encryptionKey: this.deps.encryptionKey,
      })

      /**
       * Persist the freshly generated identity before opening the socket.
       *
       * Baileys only emits `creds.update` when something changes, and nothing
       * changes while the QR is on screen. Without this write there is a window
       * where the user scans the code, the process dies, and the phone is left
       * with a paired device the database knows nothing about — a ghost that
       * only goes away by hand, from the linked devices list on the phone.
       */
      if (auth.isNew) {
        await auth.saveCreds()
      }

      adapter = new BaileysAdapter({
        sessionId,
        authState: auth,
        logger: pino({
          level: this.deps.engineLogLevel,
          base: { sessionId, component: 'baileys' },
        }),
        onEvent,
        historyDays: this.deps.historyDays,
      })
      clearAuth = auth.clear
    }

    const entry: RunningSession = {
      orgId,
      adapter,
      attempts: 0,
      timer: null,
      leaseTimer: null,
      leaseConfirmedAt: acquiringAt,
      renewing: false,
      leaseWatch: null,
      stopping: false,
      qrAnnounced: false,
      clearAuth,
    }
    this.running.set(sessionId, entry)

    // Starts serving stop, logout and pairing code coming from other replicas.
    await this.deps.commands.claim(sessionId, (request) =>
      this.handleRemote(orgId, sessionId, request),
    )

    entry.leaseTimer = setInterval(() => {
      void this.renewLease(orgId, sessionId)
    }, this.leaseRenewMs)
    entry.leaseTimer.unref()
    entry.leaseWatch = setInterval(() => {
      void this.watchLease(orgId, sessionId)
    }, this.leaseWatchMs())
    entry.leaseWatch.unref()

    await repo.setStatus(sessionId, 'connecting', { ownerNodeId: this.deps.nodeId })
    await repo.recordEvent({
      sessionId,
      type: 'lease_acquired',
      cause: `Ownership acquired by node ${this.deps.nodeId}`,
      causeCode: 'ownership_acquired',
      detail: { node: this.deps.nodeId },
      nodeId: this.deps.nodeId,
    })
    await repo.recordEvent({
      sessionId,
      type: 'connecting',
      nodeId: this.deps.nodeId,
    })

    try {
      await adapter.connect()
    } catch (error) {
      await this.teardown(sessionId)
      await repo.setStatus(sessionId, 'disconnected', { ownerNodeId: null })
      await repo.recordEvent({
        sessionId,
        type: 'error',
        cause: error instanceof Error ? error.message : 'failed to connect',
        causeCode: 'connect_failed',
        nodeId: this.deps.nodeId,
      })
      throw error
    }
  }

  /**
   * Renews ownership. Losing the renewal means releasing the session now.
   *
   * Pushing on would be worse than stopping: if the lease expired, another
   * replica may already have taken over, and two sockets on the same number
   * knock each other down.
   */
  /**
   * How long before the lease could expire the socket goes down: a fifth of
   * the TTL, at most three seconds. The lease expires in Redis whether or not
   * Redis answers us, and another node can adopt only after it expires, so
   * stepping down this much earlier means two sockets never coexist.
   */
  private leaseSafetyMs(): number {
    return Math.min(Math.floor(this.deps.lease.ttl / 5), 3000)
  }

  private leaseWatchMs(): number {
    return Math.max(50, Math.floor(this.leaseSafetyMs() / 2))
  }

  /**
   * Fail closed, on a clock of our own. Waiting for the renewal to fail is not
   * enough: a partition that drops packets never answers at all, and the node
   * would keep its socket while another adopts the session.
   */
  private async watchLease(orgId: string, sessionId: string): Promise<void> {
    const current = this.running.get(sessionId)
    if (!current) return
    const deadline = current.leaseConfirmedAt + this.deps.lease.ttl - this.leaseSafetyMs()
    if (Date.now() >= deadline) await this.stepDown(orgId, sessionId)
  }

  private async renewLease(orgId: string, sessionId: string): Promise<void> {
    const current = this.running.get(sessionId)
    if (!current || current.renewing) return

    current.renewing = true
    const startedAt = Date.now()
    try {
      // Bounded: a renewal that has not answered by then is not coming.
      const limit = Math.min(this.leaseRenewMs, Math.floor(this.deps.lease.ttl / 3))
      const renewed = await Promise.race([
        this.deps.lease.renew(sessionId),
        new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), limit).unref()),
      ])
      if (renewed === true) {
        // From when the renewal was sent: Redis extended the lease no later than that.
        current.leaseConfirmedAt = startedAt
        return
      }
      if (renewed === 'timeout') {
        this.deps.logger.error({ sessionId }, 'ownership renewal did not answer')
        return
      }
    } catch (error) {
      this.deps.logger.error({ err: error, sessionId }, 'failed to renew ownership')
      return
    } finally {
      current.renewing = false
    }

    // Redis answered: the lease is someone else's now.
    await this.stepDown(orgId, sessionId)
  }

  /**
   * Lets go of a session whose lease is gone or may be gone. The socket closes
   * first; the Redis cleanup after it is best effort, because Redis may be the
   * thing that is unreachable and must not hold the socket open.
   */
  private async stepDown(orgId: string, sessionId: string): Promise<void> {
    const entry = this.running.get(sessionId)
    if (!entry) return
    this.deps.logger.warn({ sessionId }, 'ownership lost, releasing session')

    entry.stopping = true
    this.running.delete(sessionId)
    if (entry.timer) clearTimeout(entry.timer)
    if (entry.leaseTimer) clearInterval(entry.leaseTimer)
    if (entry.leaseWatch) clearInterval(entry.leaseWatch)

    await entry.adapter.disconnect().catch((error) => {
      this.deps.logger.warn({ err: error, sessionId }, 'failed to close the socket')
    })

    void Promise.allSettled([
      this.deps.commands.unclaim(sessionId),
      this.deps.lease.release(sessionId),
    ])

    await this.repo(orgId)
      .recordEvent({
        sessionId,
        type: 'lease_lost',
        cause: 'Ownership expired and was taken over by another node',
        causeCode: 'ownership_lost',
        nodeId: this.deps.nodeId,
      })
      .catch(() => undefined)
  }

  /** Tears down the local state without touching the database or the socket. */
  private async teardown(sessionId: string): Promise<void> {
    const entry = this.running.get(sessionId)
    this.running.delete(sessionId)

    if (entry?.timer) clearTimeout(entry.timer)
    if (entry?.leaseTimer) clearInterval(entry.leaseTimer)
    if (entry?.leaseWatch) clearInterval(entry.leaseWatch)

    await this.deps.commands.unclaim(sessionId)
    // Best effort: with Redis down the lease expires on its own anyway, and a
    // failure here must not keep the socket below from closing.
    await this.deps.lease.release(sessionId).catch((error) => {
      this.deps.logger.warn({ err: error, sessionId }, 'failed to release ownership')
    })
  }

  /**
   * A command from another replica runs only for the org it names. The routes
   * already load the session by org and the bus is sealed; this is the second
   * check, so the owner never acts on a session for an org that is not its own.
   */
  private async handleRemote(
    orgId: string,
    sessionId: string,
    request: { orgId: string; command: string; payload?: Record<string, unknown> },
  ): Promise<unknown> {
    if (request.orgId !== orgId) throw notFound('Session not found.')
    return this.handleCommand(orgId, sessionId, request.command, request.payload)
  }

  /** Runs a command that arrived from another replica. */
  private async handleCommand(
    orgId: string,
    sessionId: string,
    command: string,
    payload?: Record<string, unknown>,
  ): Promise<unknown> {
    switch (command) {
      case 'stop':
        await this.stop(orgId, sessionId)
        return { status: 'disconnected' }

      case 'logout':
        await this.stop(orgId, sessionId, { logout: true })
        return { status: 'logged_out' }

      case 'pairing-code': {
        const phoneNumber = typeof payload?.phoneNumber === 'string' ? payload.phoneNumber : ''
        return { code: await this.requestPairingCode(orgId, sessionId, phoneNumber) }
      }

      case 'engine':
        return this.runEngineOp(sessionId, payload as unknown as EngineOp)

      default:
        throw new Error(`unknown command: ${command}`)
    }
  }

  async stop(orgId: string, sessionId: string, options?: { logout?: boolean }): Promise<void> {
    const repoInicial = this.repo(orgId)
    /*
     * The intent is written even if the session runs on another node — and
     * it is the ownership check: the effects below key only on the session id,
     * so a session that is not this org's stops here, refused, instead of
     * being cleared while the org-scoped writes match nothing.
     */
    if (!(await repoInicial.setDesiredState(sessionId, 'stopped'))) {
      throw notFound('Session not found.')
    }
    const running = this.running.get(sessionId)
    if (running && running.orgId !== orgId) throw notFound('Session not found.')
    await this.deps.qrCache.clear(sessionId)

    const entry = this.running.get(sessionId)
    if (!entry) {
      // Stopping something already stopped is not an error — same desired state.
      if (options?.logout) await this.clearCredentials(orgId, sessionId)
      return
    }

    entry.stopping = true
    await this.teardown(sessionId)

    await entry.adapter.disconnect({ logout: options?.logout ?? false })

    const repo = repoInicial
    if (options?.logout) {
      await entry.clearAuth()
      await repo.setStatus(sessionId, 'logged_out', {
        ownerNodeId: null,
        phoneNumber: null,
        lastDisconnectedAt: new Date(),
      })
      await repo.recordEvent({
        sessionId,
        type: 'logged_out',
        cause: 'Logout requested',
        causeCode: 'logout_requested',
        nodeId: this.deps.nodeId,
      })
    } else {
      await repo.setStatus(sessionId, 'disconnected', {
        ownerNodeId: null,
        lastDisconnectedAt: new Date(),
      })
      await repo.recordEvent({
        sessionId,
        type: 'disconnected',
        cause: 'Stopped by command',
        causeCode: 'stopped_by_command',
        nodeId: this.deps.nodeId,
      })
    }
  }

  /**
   * Stops the session wherever it happens to be.
   *
   * If it runs here, it runs straight away. If it runs on another replica, the
   * command travels to the owner — without this, stopping a session would work
   * or not depending on the node the balancer picked, which is the kind of
   * intermittent behaviour that is impossible to debug in production.
   */
  async stopAnywhere(
    orgId: string,
    sessionId: string,
    options?: { logout?: boolean },
  ): Promise<void> {
    if (this.running.has(sessionId)) {
      return this.stop(orgId, sessionId, options)
    }

    const owner = await this.deps.lease.owner(sessionId)
    if (!owner || owner === this.deps.nodeId) {
      // No owner: all that is left is to set the state right in the database.
      return this.stop(orgId, sessionId, options)
    }

    // The receiving node writes the intent, so it holds even if routing fails.
    if (!(await this.repo(orgId).setDesiredState(sessionId, 'stopped'))) {
      throw notFound('Session not found.')
    }

    const response = await this.deps.commands.send({
      sessionId,
      orgId,
      ownerNodeId: owner,
      command: options?.logout ? 'logout' : 'stop',
    })

    if (!response.ok) {
      throw conflict(`Failed to forward the command to node ${owner}: ${response.error}`)
    }
  }

  /** Pairing code, routed to the owner node when needed. */
  async requestPairingCodeAnywhere(
    orgId: string,
    sessionId: string,
    phoneNumber: string,
  ): Promise<string> {
    if (this.running.has(sessionId)) {
      return this.requestPairingCode(orgId, sessionId, phoneNumber)
    }

    const owner = await this.deps.lease.owner(sessionId)
    if (!owner || owner === this.deps.nodeId) {
      throw badRequest('Start the session before requesting a pairing code.')
    }

    const response = await this.deps.commands.send({
      sessionId,
      orgId,
      ownerNodeId: owner,
      command: 'pairing-code',
      payload: { phoneNumber },
    })

    if (!response.ok) {
      throw conflict(`Failed to forward the command to node ${owner}: ${response.error}`)
    }

    const code = (response.result as { code?: unknown } | undefined)?.code
    if (typeof code !== 'string') {
      throw conflict('The owner node returned an unexpected response.')
    }
    return code
  }

  /** Runs an operation against the live adapter on this node. */
  private async runEngineOp(sessionId: string, op: EngineOp): Promise<unknown> {
    const adapter = this.running.get(sessionId)?.adapter
    if (!adapter) throw badRequest('The session is not running.')

    const unsupported = () =>
      badRequest(`The ${adapter.engine} engine does not support this operation.`)

    switch (op?.op) {
      case 'checkNumbers':
        if (!adapter.checkNumbers) throw unsupported()
        return adapter.checkNumbers(op.phones)
      case 'profilePicture':
        if (!adapter.profilePicture) throw unsupported()
        return { url: await adapter.profilePicture(op.jid) }
      case 'listGroups':
        if (!adapter.listGroups) throw unsupported()
        return adapter.listGroups()
      case 'markRead':
        if (!adapter.markRead) throw unsupported()
        await adapter.markRead(op.keys)
        return { ok: true }
      case 'resolvePhone':
        return { phone: adapter.resolvePhone ? await adapter.resolvePhone(op.jid) : null }
      case 'refreshMedia':
        if (!adapter.refreshMedia) throw unsupported()
        return { descriptor: await adapter.refreshMedia(op.descriptor) }
      default:
        throw badRequest('Unknown engine operation.')
    }
  }

  /**
   * An operation that needs the live connection, run on whichever node holds
   * the session. Same routing as the pairing code: local when the session is
   * here, over the command bus otherwise.
   */
  async engineOpAnywhere<T = unknown>(orgId: string, sessionId: string, op: EngineOp): Promise<T> {
    if (this.running.has(sessionId)) {
      return (await this.runEngineOp(sessionId, op)) as T
    }

    const owner = await this.deps.lease.owner(sessionId)
    if (!owner || owner === this.deps.nodeId) {
      throw badRequest('The session is not running. Start it first.')
    }

    const response = await this.deps.commands.send({
      sessionId,
      orgId,
      ownerNodeId: owner,
      command: 'engine',
      payload: op as unknown as Record<string, unknown>,
    })
    if (!response.ok) {
      throw badRequest(response.error ?? `Node ${owner} could not run the operation.`)
    }
    return response.result as T
  }

  /** The node that holds the session right now, or null if it is free. */
  async ownerOf(sessionId: string): Promise<string | null> {
    return this.deps.lease.owner(sessionId)
  }

  /** Ownership of several sessions in a single query. */
  async ownersOf(sessionIds: string[]): Promise<Map<string, string>> {
    return this.deps.lease.owners(sessionIds)
  }

  /** Wipes the auth state of a session that is not running. */
  private async clearCredentials(orgId: string, sessionId: string): Promise<void> {
    const auth = await usePostgresAuthState({
      db: this.deps.db,
      sessionId,
      encryptionKey: this.deps.encryptionKey,
    })
    await auth.clear()
    await this.repo(orgId).setStatus(sessionId, 'logged_out', { phoneNumber: null })
  }

  async requestPairingCode(orgId: string, sessionId: string, phoneNumber: string): Promise<string> {
    const entry = this.running.get(sessionId)
    if (!entry) {
      throw badRequest('Start the session before requesting a pairing code.')
    }

    const code = await entry.adapter.requestPairingCode(phoneNumber)
    await this.repo(orgId).recordEvent({
      sessionId,
      type: 'pairing_requested',
      cause: 'Pairing code requested',
      causeCode: 'pairing_code_requested',
      nodeId: this.deps.nodeId,
    })

    return code
  }

  /**
   * `source` is the connection the event came from, which is not always the one
   * running now: a socket the node let go of still reports its own close, and
   * WhatsApp still sends it a 440 when the next one opens. Looking the session
   * up by id alone made that late close remove the entry of the new connection.
   * Nobody renewed its lease, the scanner adopted the session again, and the
   * 440 of each socket removed the one after it — a reconnection loop with no
   * way out but a restart.
   */
  private async handleEvent(
    orgId: string,
    sessionId: string,
    source: EngineAdapter,
    event: EngineEvent,
  ): Promise<void> {
    const repo = this.repo(orgId)
    const running = this.running.get(sessionId)
    const entry = running?.adapter === source ? running : undefined
    /** Asked again after every wait: the session can be adopted meanwhile. */
    const replaced = () => {
      const current = this.running.get(sessionId)
      return current !== undefined && current.adapter !== source
    }

    switch (event.type) {
      case 'qr': {
        if (!entry) return
        // Published so that any replica can answer the QR query.
        await this.deps.qrCache.publish(sessionId, event.qr)

        // The QR is refreshed every few seconds: recording each one would be noise.
        if (!entry.qrAnnounced) {
          entry.qrAnnounced = true
          await repo.setStatus(sessionId, 'pairing')
          await repo.recordEvent({
            sessionId,
            type: 'pairing_requested',
            cause: 'QR generated',
            causeCode: 'qr_generated',
            nodeId: this.deps.nodeId,
          })
        }
        return
      }

      case 'status': {
        if (event.status === 'connected') return // handled in 'paired'
        if (!entry) return
        await repo.setStatus(sessionId, event.status)
        await this.notifyStatus(orgId, sessionId, { status: event.status })
        return
      }

      case 'paired': {
        if (!entry) return
        entry.attempts = 0
        entry.qrAnnounced = false

        // Paired: the code stops being valid.
        await this.deps.qrCache.clear(sessionId)

        const now = new Date()
        const session = await repo.findById(sessionId)

        /*
         * A simulator session may declare itself older than it is.
         *
         * The warm-up curve reads this stamp, so without it every simulated
         * number is a day-zero number and the caps stay at 5% — which is the
         * correct answer for a number paired a minute ago, and makes it
         * impossible to exercise anything downstream of the budget. The guard
         * on the engine is what keeps it honest: no real session can reach it,
         * so nothing here can hand a Baileys or Cloud API number an age it did
         * not earn.
         */
        const ageDays =
          session?.engine === 'simulator'
            ? ((await this.simulatorScenario(sessionId, session.name)).ageDays ??
              DEFAULT_SCENARIO.ageDays)
            : 0
        const pairedAt = ageDays > 0 ? new Date(now.getTime() - ageDays * 86_400_000) : now

        await repo.setStatus(sessionId, 'connected', {
          phoneNumber: event.phoneNumber,
          lastConnectedAt: now,
          ownerNodeId: this.deps.nodeId,
          // Session age feeds the warm-up curve: only stamped on the 1st pairing.
          ...(session?.pairedAt ? {} : { pairedAt }),
        })

        await repo.recordEvent({
          sessionId,
          type: session?.pairedAt ? 'connected' : 'paired',
          cause: session?.pairedAt ? 'Connected' : 'Paired',
          causeCode: session?.pairedAt ? 'connected' : 'paired',
          nodeId: this.deps.nodeId,
        })

        await this.notifyStatus(orgId, sessionId, {
          status: 'connected',
          cause: session?.pairedAt ? 'Connected' : 'Paired',
        })
        return
      }

      case 'credentials':
        return

      case 'message.received':
      case 'message.status': {
        // One failing observer must not take down the others or the session.
        await Promise.allSettled(
          this.messageHandlers.map((handler) => handler({ orgId, sessionId }, event)),
        ).then((results) => {
          for (const result of results) {
            if (result.status === 'rejected') {
              this.deps.logger.error(
                { err: result.reason, sessionId, event: event.type },
                'message observer failed',
              )
            }
          }
        })
        return
      }

      case 'closed': {
        if (replaced()) {
          this.deps.logger.info(
            { sessionId, rawCode: event.rawCode },
            'a replaced connection closed, the current one stays',
          )
          return
        }

        await repo.recordEvent({
          sessionId,
          type: event.loggedOut ? 'logged_out' : 'disconnected',
          rawCode: event.rawCode,
          cause: event.cause,
          /*
           * The protocol code is the stable identity here, so the panel keys
           * off it rather than off the sentence. A cause the table does not
           * know still arrives as prose, which is the right fallback: better
           * an untranslated reason than a disconnect with no reason at all.
           */
          causeCode: event.rawCode != null ? `disconnect_${event.rawCode}` : null,
          nodeId: this.deps.nodeId,
        })

        await this.notifyStatus(orgId, sessionId, {
          status: event.loggedOut ? 'logged_out' : 'disconnected',
          cause: event.cause,
          rawCode: event.rawCode,
        })
        if (replaced()) return

        if (event.loggedOut) {
          if (entry) this.forget(sessionId, entry)
          await entry?.clearAuth()
          await repo.setStatus(sessionId, 'logged_out', {
            ownerNodeId: null,
            phoneNumber: null,
            lastDisconnectedAt: new Date(),
          })
          return
        }

        if (!entry || entry.stopping || !event.shouldReconnect) {
          if (entry) this.forget(sessionId, entry)
          await repo.setStatus(sessionId, 'disconnected', {
            ownerNodeId: null,
            lastDisconnectedAt: new Date(),
          })
          return
        }

        await repo.setStatus(sessionId, 'disconnected', { lastDisconnectedAt: new Date() })

        this.scheduleReconnect(orgId, sessionId, entry, event.rawCode)
        return
      }
    }
  }

  /** Drops this connection's entry and timers, and never another one's. */
  private forget(sessionId: string, entry: RunningSession): void {
    if (entry.timer) clearTimeout(entry.timer)
    if (entry.leaseTimer) clearInterval(entry.leaseTimer)
    if (entry.leaseWatch) clearInterval(entry.leaseWatch)
    if (this.running.get(sessionId) === entry) this.running.delete(sessionId)
  }

  private scheduleReconnect(
    orgId: string,
    sessionId: string,
    entry: RunningSession,
    rawCode: number | null,
  ): void {
    const isRestart = rawCode === RESTART_REQUIRED

    // The post-pairing restart is not a failure, so it spends no attempt.
    if (!isRestart) entry.attempts += 1

    if (entry.attempts > this.maxAttempts) {
      this.deps.logger.warn(
        { sessionId, attempts: entry.attempts },
        'reconnect limit reached, giving up',
      )
      this.running.delete(sessionId)
      void this.repo(orgId)
        .recordEvent({
          sessionId,
          type: 'error',
          cause: `Gave up reconnecting after ${this.maxAttempts} attempts`,
          causeCode: 'gave_up_reconnecting',
          detail: { attempts: this.maxAttempts },
          nodeId: this.deps.nodeId,
        })
        .catch(() => {})
      return
    }

    const delay = isRestart ? RESTART_DELAY_MS : reconnectDelayMs(entry.attempts)
    this.deps.logger.info({ sessionId, delay, attempt: entry.attempts }, 'reconnecting')

    entry.timer = setTimeout(() => {
      if (entry.stopping) return

      void entry.adapter.connect().catch((error) => {
        this.deps.logger.error({ err: error, sessionId }, 'failed to reconnect')
        // A socket that never opens emits no 'close': reschedule from here.
        this.scheduleReconnect(orgId, sessionId, entry, null)
      })
    }, delay)
  }

  /**
   * Shuts everything down without logging out — the credentials stay valid for
   * the next boot.
   *
   * Releasing the leases explicitly is what makes a planned shutdown fast:
   * without it, sessions would only come free once the TTL expired, and another
   * replica would take up to fifteen seconds to pick up what it could pick up
   * right away. `desired_state` stays 'running', so they come back on their own.
   */
  async shutdown(): Promise<void> {
    const entries = [...this.running.entries()]

    await Promise.allSettled(
      entries.map(async ([sessionId, entry]) => {
        entry.stopping = true
        await this.teardown(sessionId)
        await entry.adapter.disconnect()
        await this.repo(entry.orgId).setStatus(sessionId, 'disconnected', {
          ownerNodeId: null,
          lastDisconnectedAt: new Date(),
        })
      }),
    )

    this.running.clear()
  }
}
