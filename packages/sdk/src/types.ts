/** API contracts. They mirror the server's responses. */

export type Engine = 'baileys' | 'cloud_api' | 'wwebjs' | 'whatsmeow'

export type SessionStatus =
  | 'created'
  | 'pairing'
  | 'connecting'
  | 'connected'
  | 'disconnected'
  | 'logged_out'
  | 'banned'

export interface Session {
  id: string
  name: string
  engine: Engine
  status: SessionStatus
  phoneNumber: string | null
  ownerNodeId: string | null
  pairedAt: string | null
  lastConnectedAt: string | null
  lastDisconnectedAt: string | null
  createdAt: string
  desiredState: 'running' | 'stopped'
  running: boolean
  runningHere: boolean
}

export interface SessionEvent {
  id: string
  type: string
  /** Raw protocol code, when there is one. It is what tells 428 from 440. */
  rawCode: number | null
  cause: string | null
  nodeId: string | null
  createdAt: string
}

export interface EngineCapabilities {
  qrPairing: boolean
  codePairing: boolean
  groups: boolean
  channels: boolean
  presence: boolean
  reactions: boolean
  editMessage: boolean
  freeformMessaging: boolean
  mediaSend: boolean
  mediaReceive: boolean
  history: boolean
}

export interface EngineInfo {
  engine: Engine
  available: boolean
  capabilities: EngineCapabilities
}

export interface CloudApiCredentials {
  phoneNumberId: string
  accessToken: string
  verifyToken: string
  appSecret: string
  graphVersion?: string
}

export type OutboxStatus = 'queued' | 'sending' | 'sent' | 'failed' | 'dead' | 'held'

export interface EnqueuedMessage {
  id: string
  status: OutboxStatus
  clientMessageId: string
  /**
   * True when the `clientMessageId` already existed. The send returned is the
   * original one — no second message was created.
   */
  duplicate: boolean
  scheduledAt?: string | null
}

export interface OutboxMessage {
  id: string
  sessionId: string
  chatId: string
  status: OutboxStatus
  attempts: number
  clientMessageId: string
  engineMessageId: string | null
  lastError: string | null
  scheduledAt: string | null
  createdAt: string
}

export interface WebhookEndpoint {
  id: string
  url: string
  events: string[]
  active: boolean
  createdAt: string
  /** Only shows up on creation. Storing it here is the only chance. */
  secret?: string
}

export interface RiskSnapshot {
  score: {
    value: number
    factors: Array<{
      /** one_sided_conversation, new_contacts, delivery_failure, speed. */
      name: string
      points: number
      max: number
      /** The fact in English prose. */
      detail: string
      /** The numbers behind `detail`, for callers that word it themselves. */
      values: Record<string, number>
    }>
  }
  usage: { minute: number; hour: number; day: number; newContactsToday: number }
  limits: { perMinute: number; perHour: number; perDay: number; newContactsPerDay: number }
  baseLimits: { perMinute: number; perHour: number; perDay: number; newContactsPerDay: number }
  warmup: { ageInDays: number; factor: number }
  /** 1 is normal pace; below that, the brake is on. */
  throttleFactor: number
}

export interface Series {
  metric: string
  points: Array<{ bucket: string; value: number }>
}

export interface KpiSessions {
  sessions: Array<{
    sessionId: string
    name: string
    status: string
    disconnects: number
    reconnects: number
    lastCause: string | null
    lastDisconnectAt: string | null
    mtbfMinutes: number | null
  }>
}

export interface KpiDelivery {
  funnel: {
    sent: number
    delivered: number
    read: number
    failed: number
    deliveryRate: number
    readRate: number
  }
  latencyMs: { p50: number | null; p95: number | null; p99: number | null }
  queue: { queued: number; sending: number; dead: number }
  webhooks: { delivered: number; dead: number }
  throughput: Series[]
}

export interface KpiRisk {
  decisions: { allowed: number; delayed: number; throttled: number; held: number }
  newContacts: number
  scoreSeries: Series[]
  holdSeries: Series[]
}

export interface KpiBusiness {
  volume: Series[]
  activeChats: number
  responseRate: number
  firstResponseSeconds: { p50: number | null; p95: number | null }
  topChats: Array<{ chatId: string; messages: number; lastAt: string }>
  byType: Array<{ type: string; count: number }>
}

export interface KpiWindow {
  /** Hours back. Default 24, ceiling 720. */
  hours?: number
  sessionId?: string
}

/** Body of the events delivered by webhook. */
export interface WebhookEvent<T = Record<string, unknown>> {
  event:
    | 'message.received'
    | 'message.sent'
    | 'message.status'
    | 'message.failed'
    | 'session.status'
  data: T
}

/** Media to send: a URL the gateway downloads, or the file in base64. */
export interface MediaInput {
  url?: string
  base64?: string
  mimeType?: string
  fileName?: string
}

/** Everything a send can carry. `replyTo` is the `messageId` of a received message. */
export type MessageContent =
  | { type: 'text'; text: string; replyTo?: string; linkPreview?: boolean }
  | { type: 'image' | 'video' | 'document'; media: MediaInput; caption?: string; replyTo?: string }
  | { type: 'audio'; media: MediaInput; voice?: boolean; replyTo?: string }
  | { type: 'sticker'; media: MediaInput; replyTo?: string }
  | {
      type: 'location'
      latitude: number
      longitude: number
      name?: string
      address?: string
      replyTo?: string
    }
  | { type: 'contact'; displayName: string; vcard: string; replyTo?: string }
  | { type: 'reaction'; messageId: string; emoji: string }
  | { type: 'edit'; messageId: string; text: string }
  | { type: 'delete'; messageId: string }

/** `data` of the `message.received` webhook. */
export interface MessageReceived {
  sessionId: string
  messageId: string
  chatId: string
  /** The chat in the other addressing form (phone ↔ LID), when known. */
  chatIdAlt: string | null
  from: string | null
  fromAlt: string | null
  /** The sender's number, digits only, resolved from a LID when needed. */
  fromPhone: string | null
  pushName: string | null
  type: string
  body: string | null
  quotedMessageId: string | null
  hasMedia: boolean
  /**
   * Download with `messages.downloadMedia(sessionId, id)`, where `id` is the
   * last-but-one segment of `path` (the stored message). The WhatsApp
   * `messageId` also works while no other contact used the same one; the id is
   * chosen by the sender, so prefer the path. `sha256` and `fileName` are
   * declared by the sender, not computed here.
   */
  media: {
    mimeType: string | null
    fileName: string | null
    size: number | null
    sha256: string | null
    path: string
  } | null
  /** Came from history sync (only reaches you through redelivery). */
  history: boolean
  /** Held by WhatsApp while the number was offline and delivered on reconnect. */
  offline?: true
  redelivered: boolean
  timestamp: string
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

export interface RedeliveryResult {
  count: number
  dryRun: boolean
  messages: Array<{
    messageId: string
    chatId: string
    fromPhone: string | null
    type: string
    hasMedia: boolean
    history: boolean
    timestamp: string
  }>
}
