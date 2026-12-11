import { describe, expect, it } from 'vitest'
import {
  extractContent,
  extractMedia,
  parseMediaDescriptor,
  phoneOfJid,
  quotedMessageId,
  senderOf,
  toBaileysContent,
} from '../src/engines/baileys/mapping'
import { isExpiredMediaError } from '../src/engines/baileys/media'

const mediaKey = new Uint8Array([1, 2, 3, 4])
const sha = new Uint8Array([9, 9, 9])

describe('phoneOfJid', () => {
  it('reads the number of phone JIDs, with or without a device suffix', () => {
    expect(phoneOfJid('5511999998888@s.whatsapp.net')).toBe('5511999998888')
    expect(phoneOfJid('5511999998888:12@s.whatsapp.net')).toBe('5511999998888')
    expect(phoneOfJid('5511999998888@c.us')).toBe('5511999998888')
  })

  it('refuses LIDs, groups and broadcasts: none of them is a phone number', () => {
    expect(phoneOfJid('123456789012345@lid')).toBeNull()
    expect(phoneOfJid('120363000000000000@g.us')).toBeNull()
    expect(phoneOfJid('status@broadcast')).toBeNull()
    expect(phoneOfJid(null)).toBeNull()
  })
})

describe('senderOf', () => {
  it('direct chat addressed by phone: the number comes from the chat', () => {
    const sender = senderOf({
      remoteJid: '5511999998888@s.whatsapp.net',
      remoteJidAlt: '123456789012345@lid',
      fromMe: false,
      id: 'A',
    })
    expect(sender).toEqual({
      fromJid: '5511999998888@s.whatsapp.net',
      fromJidAlt: '123456789012345@lid',
      phone: '5511999998888',
    })
  })

  /** The bug that drops receipts: preferring the LID leaves nothing to match. */
  it('direct chat addressed by LID: the number comes from remoteJidAlt', () => {
    const sender = senderOf({
      remoteJid: '123456789012345@lid',
      remoteJidAlt: '5511999998888@s.whatsapp.net',
      fromMe: false,
      id: 'A',
    })
    expect(sender.fromJid).toBe('123456789012345@lid')
    expect(sender.phone).toBe('5511999998888')
  })

  it('group: the sender is the participant, in either form', () => {
    const sender = senderOf({
      remoteJid: '120363000000000000@g.us',
      participant: '123456789012345@lid',
      participantAlt: '5511977776666@s.whatsapp.net',
      fromMe: false,
      id: 'A',
    })
    expect(sender.fromJid).toBe('123456789012345@lid')
    expect(sender.phone).toBe('5511977776666')
  })

  it('LID with no alternative: no number, and no guess', () => {
    const sender = senderOf({ remoteJid: '123456789012345@lid', fromMe: false, id: 'A' })
    expect(sender.phone).toBeNull()
  })

  it('own messages have no sender', () => {
    expect(senderOf({ remoteJid: '5511999998888@s.whatsapp.net', fromMe: true, id: 'A' })).toEqual({
      fromJid: null,
      fromJidAlt: null,
      phone: null,
    })
  })
})

describe('extractMedia', () => {
  const key = { remoteJid: '5511999998888@s.whatsapp.net', id: 'MSG1', fromMe: false }

  it('describes an image and keeps only its media part in the descriptor', () => {
    const media = extractMedia(key, {
      imageMessage: {
        mediaKey,
        directPath: '/v/t62/abc',
        mimetype: 'image/jpeg',
        fileLength: 2048,
        fileSha256: sha,
        caption: 'nota',
      },
      extendedTextMessage: { text: 'must not leak into the descriptor' },
    })

    expect(media).toMatchObject({ mimeType: 'image/jpeg', fileName: null, size: 2048 })
    expect(media?.sha256).toBe(Buffer.from(sha).toString('base64'))

    const descriptor = parseMediaDescriptor(media?.descriptor as string)
    expect(descriptor.type).toBe('image')
    expect(descriptor.key.id).toBe('MSG1')
    expect(Object.keys(descriptor.message)).toEqual(['imageMessage'])
    // The media key survives the JSON round trip as bytes.
    expect(Buffer.from(descriptor.message.imageMessage?.mediaKey as Uint8Array)).toEqual(
      Buffer.from(mediaKey),
    )
  })

  it('unwraps a document sent with a caption and keeps its file name', () => {
    const media = extractMedia(key, {
      documentWithCaptionMessage: {
        message: {
          documentMessage: {
            mediaKey,
            directPath: '/v/t62/doc',
            mimetype: 'application/pdf',
            fileName: 'recibo.pdf',
            caption: 'almoço',
          },
        },
      },
    })
    expect(media).toMatchObject({ mimeType: 'application/pdf', fileName: 'recibo.pdf' })
    expect(parseMediaDescriptor(media?.descriptor as string).type).toBe('document')
  })

  it('returns null for text and for media without a key (nothing to download)', () => {
    expect(extractMedia(key, { conversation: 'oi' })).toBeNull()
    expect(
      extractMedia(key, { imageMessage: { directPath: '/x', mimetype: 'image/jpeg' } }),
    ).toBeNull()
  })

  it('the caption of a wrapped document still becomes the body', () => {
    const content = extractContent({
      documentWithCaptionMessage: {
        message: { documentMessage: { fileName: 'a.pdf', caption: 'almoço' } },
      },
    })
    expect(content).toEqual({ type: 'document', body: 'almoço' })
  })
})

describe('quotedMessageId', () => {
  it('finds the replied-to id in any content type', () => {
    expect(
      quotedMessageId({ extendedTextMessage: { text: 'sim', contextInfo: { stanzaId: 'ORIG' } } }),
    ).toBe('ORIG')
    expect(quotedMessageId({ conversation: 'sem resposta' })).toBeNull()
  })
})

describe('toBaileysContent', () => {
  const target = { chatId: '5511999998888@s.whatsapp.net', id: 'T1', fromMe: false }
  const media = { data: Buffer.from('abc'), mimeType: 'image/png', fileName: 'x.png' }

  it('text with a reply carries a quoted message', () => {
    const { message, options } = toBaileysContent({
      kind: 'text',
      text: 'oi',
      quoted: { ...target, body: 'pergunta' },
    })
    expect(message).toEqual({ text: 'oi' })
    expect(options.quoted?.key).toMatchObject({ id: 'T1', fromMe: false })
    expect(options.quoted?.message?.conversation).toBe('pergunta')
  })

  it('maps every media kind to the field Baileys expects', () => {
    expect(toBaileysContent({ kind: 'image', media, caption: 'c' }).message).toMatchObject({
      image: media.data,
      caption: 'c',
    })
    expect(toBaileysContent({ kind: 'audio', media, voice: true }).message).toMatchObject({
      ptt: true,
    })
    expect(toBaileysContent({ kind: 'document', media }).message).toMatchObject({
      fileName: 'x.png',
    })
    expect(toBaileysContent({ kind: 'sticker', media }).message).toEqual({ sticker: media.data })
  })

  it('reaction, edit and delete point at the target key', () => {
    expect(toBaileysContent({ kind: 'reaction', target, emoji: '👍' }).message).toEqual({
      react: { text: '👍', key: { remoteJid: target.chatId, id: 'T1', fromMe: false } },
    })
    expect(
      toBaileysContent({ kind: 'edit', target: { ...target, fromMe: true }, text: 'novo' }).message,
    ).toMatchObject({ text: 'novo', edit: { id: 'T1', fromMe: true } })
    expect(toBaileysContent({ kind: 'delete', target }).message).toMatchObject({
      delete: { id: 'T1' },
    })
  })

  it('location and contact', () => {
    expect(
      toBaileysContent({ kind: 'location', latitude: -23.5, longitude: -46.6, name: 'SP' }).message,
    ).toMatchObject({ location: { degreesLatitude: -23.5, degreesLongitude: -46.6, name: 'SP' } })
    expect(
      toBaileysContent({ kind: 'contact', displayName: 'Ana', vcard: 'BEGIN:VCARD' }).message,
    ).toEqual({ contacts: { displayName: 'Ana', contacts: [{ vcard: 'BEGIN:VCARD' }] } })
  })
})

describe('isExpiredMediaError', () => {
  it('recognizes CDN expiry in its usual shapes', () => {
    expect(isExpiredMediaError({ output: { statusCode: 410 } })).toBe(true)
    expect(isExpiredMediaError(new Error('Failed to fetch stream from ...: 404'))).toBe(true)
    expect(isExpiredMediaError(new Error('Media MAC mismatch'))).toBe(false)
  })
})
