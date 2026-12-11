import type { EngineType, MessageStatus, MessageType, SessionStatus } from '@awah/db'

/**
 * What each engine can do. This is the source of the public capability matrix:
 * before choosing, the user needs to know that the Cloud API has no groups and
 * that Baileys has no 24 h window.
 */
export interface EngineCapabilities {
  qrPairing: boolean
  codePairing: boolean
  groups: boolean
  channels: boolean
  presence: boolean
  reactions: boolean
  editMessage: boolean
  /** Free-form sending, with no approved template and no service window. */
  freeformMessaging: boolean
  /** Sending images, video, audio, documents and stickers. */
  mediaSend: boolean
  /** Downloading the media of received messages. */
  mediaReceive: boolean
  /** Recent history after pairing, kept for redelivery. */
  history: boolean
}

export interface SendResult {
  engineMessageId: string
  timestamp: Date
}

/** Media attached to an inbound message. The bytes are fetched on demand. */
export interface InboundMedia {
  mimeType: string | null
  fileName: string | null
  size: number | null
  /** SHA-256 of the plaintext, base64, as WhatsApp reports it. */
  sha256: string | null
  /**
   * What the engine needs to download the file later, serialized by the engine
   * itself. Opaque to everything else, and encrypted at rest because it holds
   * the media key.
   */
  descriptor: string
}

export interface InboundMessage {
  engineMessageId: string
  chatId: string
  /** The same chat in the other addressing form (phone ↔ LID), when known. */
  chatIdAlt: string | null
  fromJid: string | null
  fromJidAlt: string | null
  /**
   * The sender's phone number, digits only. WhatsApp increasingly addresses
   * people by LID alias, which is not a number: this field resolves it, and is
   * null only when WhatsApp never revealed the number.
   */
  fromPhone: string | null
  pushName: string | null
  messageType: MessageType
  body: string | null
  quotedMessageId: string | null
  media: InboundMedia | null
  fromMe: boolean
  history: boolean
  /**
   * Delivered from WhatsApp's offline queue when the device reconnected: it
   * arrived late, it is not history, and it is announced like any other.
   */
  offline?: boolean
  occurredAt: Date
}

/**
 * Bytes to send. The scheduler resolves URLs and base64 into a Buffer before
 * the adapter sees it, so every engine receives the same thing.
 */
export interface OutboundMedia {
  data: Buffer
  mimeType: string
  fileName?: string
}

/** Points at an existing message: target of a reply, reaction, edit or deletion. */
export interface MessageKeyRef {
  chatId: string
  id: string
  fromMe: boolean
  participant?: string
}

export type OutboundContent =
  | { kind: 'text'; text: string; quoted?: QuotedRef; linkPreview?: boolean }
  | { kind: 'image'; media: OutboundMedia; caption?: string; quoted?: QuotedRef }
  | { kind: 'video'; media: OutboundMedia; caption?: string; quoted?: QuotedRef }
  | { kind: 'audio'; media: OutboundMedia; voice?: boolean; quoted?: QuotedRef }
  | { kind: 'document'; media: OutboundMedia; caption?: string; quoted?: QuotedRef }
  | { kind: 'sticker'; media: OutboundMedia; quoted?: QuotedRef }
  | {
      kind: 'location'
      latitude: number
      longitude: number
      name?: string
      address?: string
      quoted?: QuotedRef
    }
  | { kind: 'contact'; displayName: string; vcard: string; quoted?: QuotedRef }
  | { kind: 'reaction'; target: MessageKeyRef; emoji: string }
  | { kind: 'edit'; target: MessageKeyRef; text: string }
  | { kind: 'delete'; target: MessageKeyRef }

/** A replied-to message: its key, plus the text, so the quote renders. */
export interface QuotedRef extends MessageKeyRef {
  body?: string | null
}

export interface NumberCheck {
  phone: string
  exists: boolean
  jid: string | null
  lid: string | null
}

export interface GroupSummary {
  id: string
  subject: string
  size: number
  owner: string | null
  announce: boolean
}

/**
 * Events an engine emits to the session manager. The manager is what turns them
 * into database writes — the adapter never touches Postgres directly, so that
 * swapping engines does not mean rewriting persistence.
 */
export type EngineEvent =
  | { type: 'status'; status: SessionStatus; detail?: Record<string, unknown> }
  /** A new QR to display. It expires in seconds and is replaced until pairing. */
  | { type: 'qr'; qr: string }
  | { type: 'paired'; phoneNumber: string | null }
  /** The credentials changed and need to be persisted. */
  | { type: 'credentials' }
  | {
      type: 'closed'
      rawCode: number | null
      cause: string
      shouldReconnect: boolean
      loggedOut: boolean
    }
  /**
   * A message arrived (or was sent from another device on the same number).
   *
   * `history` marks messages that came from history sync rather than live:
   * they are persisted, so they can be listed and redelivered, but they never
   * fire `message.received` on their own — a reconnect must not replay months
   * of conversations into the integrator.
   */
  | ({ type: 'message.received' } & InboundMessage)
  /** Protocol ACK: feeds the sent → delivered → read funnel. */
  | {
      type: 'message.status'
      engineMessageId: string
      chatId: string
      status: MessageStatus
      occurredAt: Date
    }

export type EngineEventHandler = (event: EngineEvent) => void

export interface EngineAdapter {
  readonly engine: EngineType
  readonly capabilities: EngineCapabilities

  connect(): Promise<void>

  /**
   * `logout: true` ends the session on the phone and invalidates the
   * credentials; without it, this only drops the connection and the auth state
   * stays reusable.
   */
  disconnect(options?: { logout?: boolean }): Promise<void>

  /** Pairing by 8-digit code, an alternative to the QR. */
  requestPairingCode(phoneNumber: string): Promise<string>

  /** The current QR, if a pairing is in progress. */
  currentQr(): string | null

  /**
   * Whether the engine is actually ready to send.
   *
   * Connected is not the same as ready: a session that is pairing has an open
   * socket and no identity. The scheduler uses this to put the send back on the
   * queue instead of spending an attempt — being unavailable is not a delivery
   * failure, and treating it as one would send good messages to the DLQ while
   * the user is still scanning the QR.
   */
  isReady(): boolean

  /**
   * Send straight through the engine. No route calls this: every send comes in
   * through the outbox, and it is the scheduler that drives the adapter, after
   * the risk engine frees up a slot.
   */
  sendText(chatId: string, text: string): Promise<SendResult>

  /**
   * Any kind of content: text with a reply, media, location, contact, reaction,
   * edit, deletion. Engines that do not support a kind throw `badRequest`, so
   * the outbox marks the send failed with a message that says why.
   */
  send(chatId: string, content: OutboundContent): Promise<SendResult>

  /**
   * Operations that need the live connection. Optional: an engine without one
   * of them answers 400 with "not supported by this engine".
   */
  checkNumbers?(phones: string[]): Promise<NumberCheck[]>
  profilePicture?(jid: string): Promise<string | null>
  listGroups?(): Promise<GroupSummary[]>
  markRead?(keys: MessageKeyRef[]): Promise<void>
  /** Phone number behind a LID alias, when the engine has learned it. */
  resolvePhone?(jid: string): Promise<string | null>
  /**
   * Asks the sender's phone to upload an expired media file again and returns
   * a fresh descriptor. Needs the socket, so it runs on the owner node.
   */
  refreshMedia?(descriptor: string): Promise<string>

  /**
   * Presence in the chat. The risk engine uses `composing` before sending, for
   * a time proportional to the text — a long message that appears instantly
   * gives the automation away to anyone with the chat open.
   */
  sendPresence(chatId: string, state: 'composing' | 'paused' | 'available'): Promise<void>
}
