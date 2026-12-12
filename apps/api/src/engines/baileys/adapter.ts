import makeWASocket, {
  Browsers,
  type ConnectionState,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  type WAMessage,
  type WASocket,
} from 'baileys'
import type { Logger } from 'pino'
import { badRequest } from '../../lib/errors'
import { describeDisconnect, statusCodeFromError } from '../disconnect'
import type {
  EngineAdapter,
  EngineCapabilities,
  EngineEventHandler,
  GroupSummary,
  InboundMessage,
  MessageKeyRef,
  NumberCheck,
  OutboundContent,
  SendResult,
} from '../types'
import type { PostgresAuthState } from './auth-state'
import {
  extractContent,
  extractMedia,
  mapStatus,
  phoneOfJid,
  quotedMessageId,
  senderOf,
  toBaileysContent,
  toDate,
} from './mapping'
import { refreshMediaDescriptor } from './media'

export interface BaileysAdapterDeps {
  sessionId: string
  authState: PostgresAuthState
  logger: Logger
  onEvent: EngineEventHandler
  /**
   * How far back history sync is kept, in days. Zero turns it off. History
   * messages are stored, never announced: they exist so that whatever arrived
   * while the session was down can be found and redelivered on purpose.
   */
  historyDays?: number
}

const CAPABILITIES: EngineCapabilities = {
  qrPairing: true,
  codePairing: true,
  groups: true,
  channels: true,
  presence: true,
  reactions: true,
  editMessage: true,
  freeformMessaging: true,
  mediaSend: true,
  mediaReceive: true,
  history: true,
}

/** `5511999999999:12@s.whatsapp.net` → `5511999999999`. */
export function phoneFromJid(jid: string | undefined | null): string | null {
  if (!jid) return null
  const [local] = jid.split('@')
  if (!local) return null
  const [number] = local.split(':')
  return number && /^\d+$/.test(number) ? number : null
}

export class BaileysAdapter implements EngineAdapter {
  readonly engine = 'baileys' as const
  readonly capabilities = CAPABILITIES

  private socket: WASocket | null = null
  private qr: string | null = null
  /** Tells a spontaneous drop apart from a shutdown we asked for. */
  private intentionalClose = false

  constructor(private readonly deps: BaileysAdapterDeps) {}

  async connect(): Promise<void> {
    this.intentionalClose = false

    const { version } = await fetchLatestBaileysVersion()
    const { state, saveCreds } = this.deps.authState

    this.socket = makeWASocket({
      version,
      auth: {
        creds: state.creds,
        /**
         * A cache in front of the store: without it, every Signal operation
         * turns into a trip to Postgres. With it, hot reads stay in memory and
         * the database only takes writes.
         */
        keys: makeCacheableSignalKeyStore(state.keys, this.deps.logger),
      },
      logger: this.deps.logger,
      browser: Browsers.ubuntu('AWAH'),
      /**
       * Do not mark presence as online on connect. If the gateway announces
       * itself as online, WhatsApp takes it that the user is on the device and
       * stops sending push notifications to their phone — behaviour that
       * surprises anyone using the same number day to day.
       */
      markOnlineOnConnect: false,
      /** Syncing the full history is expensive and no use to a gateway. */
      syncFullHistory: false,
    })

    this.socket.ev.on('creds.update', () => {
      void saveCreds().catch((error) => {
        this.deps.logger.error({ err: error }, 'failed to save credentials')
      })
      this.deps.onEvent({ type: 'credentials' })
    })

    this.socket.ev.on('connection.update', (update) => {
      this.handleConnectionUpdate(update)
    })

    /**
     * Everything here is a live delivery. `notify` arrived right now; `append`
     * is what WhatsApp held in the offline queue while the device was away
     * (Baileys: `node.attrs.offline ? 'append' : 'notify'`), plus the echo of
     * our own sends. Treating `append` as history, as this once did, meant
     * every message received during a reconnect was stored and never
     * announced. History is only what `messaging-history.set` brings.
     */
    this.socket.ev.on('messages.upsert', ({ messages, type }) => {
      const offline = type !== 'notify'
      for (const message of messages) this.emitMessage(message, false, offline)
    })

    /**
     * Recent history WhatsApp pushes after pairing and reconnecting. It is the
     * only way back to what arrived while the device was gone: a re-pair after
     * `device_removed` brings the last days of every chat through here.
     */
    this.socket.ev.on('messaging-history.set', ({ messages }) => {
      for (const message of messages) this.emitMessage(message, true)
    })

    this.socket.ev.on('messages.update', (updates) => {
      for (const { key, update } of updates) {
        const status = mapStatus(update?.status)
        if (!status || !key?.id || !key.remoteJid) continue

        this.deps.onEvent({
          type: 'message.status',
          engineMessageId: key.id,
          chatId: key.remoteJid,
          status,
          occurredAt: new Date(),
        })
      }
    })
  }

  private emitMessage(message: WAMessage, history: boolean, offline = false): void {
    const key = message.key
    const chatId = key?.remoteJid
    const engineMessageId = key?.id
    if (!key || !chatId || !engineMessageId) return
    // Status broadcasts are not conversations.
    if (chatId === 'status@broadcast') return

    const occurredAt = toDate(message.messageTimestamp)
    if (history) {
      const days = this.deps.historyDays ?? 14
      if (days <= 0) return
      if (Date.now() - occurredAt.getTime() > days * 86_400_000) return
    }

    const content = extractContent(message.message)
    // Protocol noise (key distribution, revocations, receipts) carries nothing.
    if (content.type === 'system' && !message.message) return

    const sender = senderOf(key)
    const event: InboundMessage = {
      engineMessageId,
      chatId,
      chatIdAlt: key.remoteJidAlt ?? null,
      fromJid: sender.fromJid,
      fromJidAlt: sender.fromJidAlt,
      fromPhone: sender.phone,
      pushName: message.pushName ?? null,
      messageType: content.type,
      body: content.body,
      quotedMessageId: quotedMessageId(message.message),
      media: extractMedia(key, message.message),
      fromMe: Boolean(key.fromMe),
      history,
      ...(offline ? { offline: true } : {}),
      occurredAt,
    }

    if (event.fromPhone || !event.fromJid || event.fromMe) {
      this.deps.onEvent({ type: 'message.received', ...event })
      return
    }

    // Only a LID: ask the mapping Baileys learned from traffic for the number.
    void this.resolvePhone(event.fromJid)
      .catch(() => null)
      .then((phone) => {
        this.deps.onEvent({ type: 'message.received', ...event, fromPhone: phone ?? null })
      })
  }

  private handleConnectionUpdate(update: Partial<ConnectionState>): void {
    const { connection, lastDisconnect, qr } = update

    if (qr) {
      // Raw text: the route decides whether to serve it as PNG or as a string.
      this.qr = qr
      this.deps.onEvent({ type: 'qr', qr })
      this.deps.onEvent({ type: 'status', status: 'pairing' })
    }

    if (connection === 'connecting') {
      this.deps.onEvent({ type: 'status', status: 'connecting' })
    }

    if (connection === 'open') {
      this.qr = null
      this.deps.onEvent({ type: 'paired', phoneNumber: phoneFromJid(this.socket?.user?.id) })
      this.deps.onEvent({ type: 'status', status: 'connected' })
    }

    if (connection === 'close') {
      this.qr = null
      const rawCode = statusCodeFromError(lastDisconnect?.error)
      const info = describeDisconnect(rawCode)

      this.deps.onEvent({
        type: 'closed',
        rawCode,
        cause: this.intentionalClose ? 'Shut down by command' : info.cause,
        shouldReconnect: !this.intentionalClose && info.shouldReconnect,
        loggedOut: info.loggedOut,
      })
    }
  }

  async disconnect(options?: { logout?: boolean }): Promise<void> {
    this.intentionalClose = true
    const socket = this.socket
    this.socket = null
    this.qr = null

    if (!socket) return

    try {
      if (options?.logout) {
        // Ends the device on the phone; the credentials stop being valid.
        await socket.logout()
      } else {
        socket.end(undefined)
      }
    } catch (error) {
      // Shutting down cannot fail: the session goes down either way.
      this.deps.logger.warn({ err: error }, 'error closing socket, continuing')
    }
  }

  async requestPairingCode(phoneNumber: string): Promise<string> {
    if (!this.socket) {
      throw badRequest('The session must be started before requesting a pairing code.')
    }

    const digits = phoneNumber.replace(/\D/g, '')
    if (digits.length < 10) {
      throw badRequest('Give the number with country code, digits only. Example: 5511999999999')
    }

    return this.socket.requestPairingCode(digits)
  }

  currentQr(): string | null {
    return this.qr
  }

  /** `user` is only filled in once pairing has finished. */
  isReady(): boolean {
    return this.socket !== null && Boolean(this.socket.user?.id)
  }

  async sendPresence(chatId: string, state: 'composing' | 'paused' | 'available'): Promise<void> {
    if (!this.isReady() || !this.socket) return

    try {
      await this.socket.sendPresenceUpdate(state, chatId)
    } catch (error) {
      // Presence is cosmetic: failing here must not stop the message going out.
      this.deps.logger.debug({ err: error, chatId }, 'failed to update presence')
    }
  }

  async sendText(chatId: string, text: string): Promise<SendResult> {
    if (!this.isReady()) {
      throw badRequest('The session is not paired. Finish pairing before sending.')
    }
    if (!this.socket) {
      throw badRequest('The session is not connected.')
    }

    return this.send(chatId, { kind: 'text', text })
  }

  async send(chatId: string, content: OutboundContent): Promise<SendResult> {
    const socket = this.readySocket()
    const { message, options } = toBaileysContent(content)

    const sent = await socket.sendMessage(chatId, message, options)
    if (!sent?.key?.id) {
      throw new Error('the engine did not return a message id')
    }

    return { engineMessageId: sent.key.id, timestamp: new Date() }
  }

  async checkNumbers(phones: string[]): Promise<NumberCheck[]> {
    const socket = this.readySocket()
    const digits = phones.map((phone) => phone.replace(/\D/g, '')).filter(Boolean)
    if (digits.length === 0) return []

    const found = (await socket.onWhatsApp(...digits)) ?? []
    return Promise.all(
      digits.map(async (phone) => {
        const hit = found.find((entry) => phoneOfJid(entry.jid) === phone)
        const jid = hit?.exists ? hit.jid : null
        const lid = jid
          ? await socket.signalRepository.lidMapping.getLIDForPN(jid).catch(() => null)
          : null
        return { phone, exists: Boolean(hit?.exists), jid, lid: lid ?? null }
      }),
    )
  }

  async profilePicture(jid: string): Promise<string | null> {
    const socket = this.readySocket()
    try {
      return (await socket.profilePictureUrl(jid, 'image')) ?? null
    } catch {
      // No picture, or the privacy settings hide it: both read as "none".
      return null
    }
  }

  async listGroups(): Promise<GroupSummary[]> {
    const socket = this.readySocket()
    const groups = await socket.groupFetchAllParticipating()
    return Object.values(groups).map((group) => ({
      id: group.id,
      subject: group.subject,
      size: group.size ?? group.participants?.length ?? 0,
      owner: group.ownerPn ?? group.owner ?? null,
      announce: Boolean(group.announce),
    }))
  }

  async markRead(keys: MessageKeyRef[]): Promise<void> {
    const socket = this.readySocket()
    await socket.readMessages(
      keys.map((ref) => ({
        remoteJid: ref.chatId,
        id: ref.id,
        fromMe: ref.fromMe,
        ...(ref.participant ? { participant: ref.participant } : {}),
      })),
    )
  }

  async resolvePhone(jid: string): Promise<string | null> {
    const direct = phoneOfJid(jid)
    if (direct) return direct
    if (!this.socket || !jid.endsWith('@lid')) return null
    const pn = await this.socket.signalRepository.lidMapping.getPNForLID(jid)
    return phoneOfJid(pn)
  }

  async refreshMedia(descriptor: string): Promise<string> {
    const socket = this.readySocket()
    return refreshMediaDescriptor(descriptor, (message) => socket.updateMediaMessage(message))
  }

  private readySocket(): WASocket {
    if (!this.socket) throw badRequest('The session is not connected.')
    if (!this.isReady()) {
      throw badRequest('The session is not paired. Finish pairing before sending.')
    }
    return this.socket
  }
}
