import type { MessageStatus, MessageType } from '@awah/db'
import {
  type AnyMessageContent,
  BufferJSON,
  extractMessageContent,
  type MiscMessageGenerationOptions,
  type proto,
  type WAMessage,
  type WAMessageKey,
} from 'baileys'
import type { InboundMedia, MessageKeyRef, OutboundContent, QuotedRef } from '../types'

/**
 * Codes from `proto.WebMessageInfo.Status`.
 *
 * The protocol only moves forward: once `read`, it never goes back to
 * `delivered`. Anything consuming the status trail can rely on that
 * monotonicity.
 */
const STATUS_BY_CODE: Record<number, MessageStatus> = {
  0: 'failed', // ERROR
  1: 'pending', // PENDING
  2: 'sent', // SERVER_ACK
  3: 'delivered', // DELIVERY_ACK
  4: 'read', // READ
  5: 'played', // PLAYED — audio listened to
}

export function mapStatus(code: number | null | undefined): MessageStatus | null {
  if (code == null) return null
  return STATUS_BY_CODE[code] ?? null
}

/** Weight of each state, so an out-of-order ACK never rolls the trail back. */
const STATUS_RANK: Record<MessageStatus, number> = {
  pending: 0,
  failed: 0,
  stale: 0,
  sent: 1,
  delivered: 2,
  read: 3,
  played: 4,
}

/**
 * ACKs often arrive out of order — a message's `delivered` can show up after
 * its `read`. Without this comparison, the dashboard would show a message
 * "going back" from read to delivered.
 */
export function isStatusAdvance(current: MessageStatus, incoming: MessageStatus): boolean {
  return STATUS_RANK[incoming] > STATUS_RANK[current]
}

export interface ExtractedContent {
  type: MessageType
  body: string | null
}

/**
 * Narrows the protocol's type union down to what AWAH persists: a category and
 * some text. A media caption goes in as the body, because that is what a search
 * over content expects to find.
 */
export function extractContent(raw: proto.IMessage | null | undefined): ExtractedContent {
  // Ephemeral, view-once and edited wrappers hide the real content one level down.
  const message = extractMessageContent(raw)
  if (!message) return { type: 'system', body: null }

  if (message.conversation) {
    return { type: 'text', body: message.conversation }
  }

  if (message.extendedTextMessage?.text) {
    return { type: 'text', body: message.extendedTextMessage.text }
  }

  if (message.imageMessage) {
    return { type: 'image', body: message.imageMessage.caption ?? null }
  }

  if (message.videoMessage) {
    return { type: 'video', body: message.videoMessage.caption ?? null }
  }

  if (message.audioMessage) {
    return { type: 'audio', body: null }
  }

  if (message.documentMessage) {
    return {
      type: 'document',
      body: message.documentMessage.caption ?? message.documentMessage.fileName ?? null,
    }
  }

  if (message.stickerMessage) {
    return { type: 'sticker', body: null }
  }

  if (message.locationMessage) {
    return { type: 'location', body: message.locationMessage.name ?? null }
  }

  if (message.contactMessage || message.contactsArrayMessage) {
    return { type: 'contact', body: message.contactMessage?.displayName ?? null }
  }

  if (message.reactionMessage) {
    return { type: 'reaction', body: message.reactionMessage.text ?? null }
  }

  if (message.pollCreationMessage) {
    return { type: 'poll', body: message.pollCreationMessage.name ?? null }
  }

  // Protocol, revocation, calls: we record that it happened, with no content.
  return { type: 'system', body: null }
}

/**
 * The protocol timestamp comes in seconds. It can arrive as a plain number or
 * as a protobuf `Long` — hence the `unknown`: `Number()` handles both via
 * valueOf, and the finiteness guard covers the rest.
 */
export function toDate(timestamp: unknown): Date {
  if (timestamp == null) return new Date()
  const seconds = typeof timestamp === 'number' ? timestamp : Number(timestamp)
  if (!Number.isFinite(seconds) || seconds <= 0) return new Date()
  return new Date(seconds * 1000)
}

/** Media kinds Baileys can download, keyed by the protocol field that carries them. */
const MEDIA_FIELDS = [
  ['imageMessage', 'image'],
  ['videoMessage', 'video'],
  ['audioMessage', 'audio'],
  ['documentMessage', 'document'],
  ['stickerMessage', 'sticker'],
] as const

type MediaField = (typeof MEDIA_FIELDS)[number][0]
export type BaileysMediaType = (typeof MEDIA_FIELDS)[number][1]

/**
 * What is persisted to download a media file later: the message key and only
 * the media part of the message. The rest of the message (text, context,
 * quoted message) stays out — it is not needed and would only widen what a
 * leaked row exposes.
 */
export interface MediaDescriptor {
  type: BaileysMediaType
  key: WAMessageKey
  message: proto.IMessage
}

const base64OrNull = (value: Uint8Array | string | null | undefined): string | null => {
  if (!value) return null
  return typeof value === 'string' ? value : Buffer.from(value).toString('base64')
}

/** Long, number or null → number or null. */
const toNumber = (value: unknown): number | null => {
  if (value == null) return null
  const n = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(n) && n >= 0 ? n : null
}

/**
 * The media of an inbound message, or null when it has none.
 *
 * A document sent with a caption arrives wrapped in
 * `documentWithCaptionMessage`; `extractMessageContent` unwraps that along with
 * the ephemeral and view-once wrappers.
 */
export function extractMedia(
  key: WAMessageKey,
  raw: proto.IMessage | null | undefined,
): InboundMedia | null {
  const message = extractMessageContent(raw)
  if (!message) return null

  for (const [field, type] of MEDIA_FIELDS) {
    const media = message[field as MediaField] as
      | (proto.Message.IImageMessage & { fileName?: string | null })
      | null
      | undefined
    if (!media?.mediaKey || !(media.directPath || media.url)) continue

    const descriptor: MediaDescriptor = {
      type,
      key: {
        remoteJid: key.remoteJid,
        id: key.id,
        fromMe: key.fromMe,
        participant: key.participant,
      },
      message: { [field]: media } as proto.IMessage,
    }

    return {
      mimeType: media.mimetype ?? null,
      fileName: type === 'document' ? (media.fileName ?? null) : null,
      size: toNumber(media.fileLength),
      sha256: base64OrNull(media.fileSha256),
      descriptor: JSON.stringify(descriptor, BufferJSON.replacer),
    }
  }

  return null
}

export function parseMediaDescriptor(serialized: string): MediaDescriptor {
  const parsed = JSON.parse(serialized, BufferJSON.reviver) as Partial<MediaDescriptor>
  if (!parsed?.type || !parsed.key || !parsed.message) {
    throw new Error('invalid media descriptor')
  }
  return parsed as MediaDescriptor
}

export function descriptorToMessage(descriptor: MediaDescriptor): WAMessage {
  return { key: descriptor.key, message: descriptor.message } as WAMessage
}

/** Id of the message this one replies to, if any. */
export function quotedMessageId(raw: proto.IMessage | null | undefined): string | null {
  const message = extractMessageContent(raw)
  if (!message) return null
  for (const value of Object.values(message)) {
    const context = (value as { contextInfo?: proto.IContextInfo | null } | null)?.contextInfo
    if (context?.stanzaId) return context.stanzaId
  }
  return null
}

const PHONE_JID = /^(\d{6,20})(?::\d+)?@(s\.whatsapp\.net|c\.us)$/

/** Digits of a phone JID; null for LIDs, groups, broadcasts and anything else. */
export function phoneOfJid(jid: string | null | undefined): string | null {
  if (!jid) return null
  return PHONE_JID.exec(jid)?.[1] ?? null
}

/**
 * The sender of an inbound message in both addressing forms.
 *
 * WhatsApp addresses people by phone number or by LID alias, and the `*Alt`
 * field carries whichever form the main one is not. For a direct chat the
 * sender is the chat; in a group it is the participant.
 */
export function senderOf(key: WAMessageKey): {
  fromJid: string | null
  fromJidAlt: string | null
  phone: string | null
} {
  const isGroup = key.remoteJid?.endsWith('@g.us') ?? false
  const fromJid = key.fromMe
    ? null
    : ((isGroup ? key.participant : key.remoteJid) ?? key.participant ?? null)
  const fromJidAlt = key.fromMe
    ? null
    : ((isGroup ? key.participantAlt : key.remoteJidAlt) ?? key.participantAlt ?? null)

  return { fromJid, fromJidAlt, phone: phoneOfJid(fromJid) ?? phoneOfJid(fromJidAlt) }
}

const toKey = (ref: MessageKeyRef): WAMessageKey => ({
  remoteJid: ref.chatId,
  id: ref.id,
  fromMe: ref.fromMe,
  ...(ref.participant ? { participant: ref.participant } : {}),
})

/** A minimal message for Baileys to render the quote: key plus text. */
const quotedMessage = (ref: QuotedRef): WAMessage =>
  ({ key: toKey(ref), message: { conversation: ref.body ?? '' } }) as WAMessage

/**
 * Translates the gateway's content into what `sendMessage` takes.
 * Kept pure so every kind can be tested without a socket.
 */
export function toBaileysContent(content: OutboundContent): {
  message: AnyMessageContent
  options: MiscMessageGenerationOptions
} {
  const options: MiscMessageGenerationOptions =
    'quoted' in content && content.quoted ? { quoted: quotedMessage(content.quoted) } : {}

  switch (content.kind) {
    case 'text':
      return { message: { text: content.text }, options }
    case 'image':
      return {
        message: {
          image: content.media.data,
          mimetype: content.media.mimeType,
          caption: content.caption,
        },
        options,
      }
    case 'video':
      return {
        message: {
          video: content.media.data,
          mimetype: content.media.mimeType,
          caption: content.caption,
        },
        options,
      }
    case 'audio':
      return {
        message: {
          audio: content.media.data,
          mimetype: content.media.mimeType,
          ptt: content.voice === true,
        },
        options,
      }
    case 'document':
      return {
        message: {
          document: content.media.data,
          mimetype: content.media.mimeType,
          fileName: content.media.fileName ?? 'file',
          caption: content.caption,
        },
        options,
      }
    case 'sticker':
      return { message: { sticker: content.media.data }, options }
    case 'location':
      return {
        message: {
          location: {
            degreesLatitude: content.latitude,
            degreesLongitude: content.longitude,
            name: content.name,
            address: content.address,
          },
        },
        options,
      }
    case 'contact':
      return {
        message: {
          contacts: { displayName: content.displayName, contacts: [{ vcard: content.vcard }] },
        },
        options,
      }
    case 'reaction':
      return { message: { react: { text: content.emoji, key: toKey(content.target) } }, options }
    case 'edit':
      return { message: { text: content.text, edit: toKey(content.target) }, options }
    case 'delete':
      return { message: { delete: toKey(content.target) }, options }
  }
}
