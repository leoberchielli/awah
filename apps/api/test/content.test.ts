import { describe, expect, it } from 'vitest'
import { loadEnv } from '../src/env'
import {
  bodyOf,
  mediaFetchPolicy,
  messageTypeOf,
  readStoredContent,
  resolveMedia,
  textLengthOf,
  toOutboundContent,
} from '../src/messaging/content'
import { messageReceivedPayload } from '../src/messaging/inbound'
import { safeFileName } from '../src/modules/chats/routes'

const noPrivate = { maxBytes: 1024, allowPrivate: false }

describe('stored content', () => {
  /** Rows queued before media existed must keep being delivered. */
  it('reads the legacy { text } payload as a text send', () => {
    expect(readStoredContent({ text: 'oi' })).toEqual({ kind: 'text', text: 'oi' })
    expect(
      readStoredContent({ content: { kind: 'location', latitude: 1, longitude: 2 } }),
    ).toMatchObject({
      kind: 'location',
    })
    expect(readStoredContent({})).toBeNull()
  })

  it('times typing against the text or the caption', () => {
    expect(textLengthOf({ kind: 'text', text: 'abcd' })).toBe(4)
    expect(textLengthOf({ kind: 'image', media: { base64: 'AA==' }, caption: 'abc' })).toBe(3)
    expect(textLengthOf({ kind: 'sticker', media: { base64: 'AA==' } })).toBe(0)
  })

  it('maps kinds to the message type column', () => {
    expect(
      messageTypeOf({ kind: 'edit', text: 'x', target: { chatId: 'c', id: 'i', fromMe: true } }),
    ).toBe('text')
    expect(messageTypeOf({ kind: 'delete', target: { chatId: 'c', id: 'i', fromMe: true } })).toBe(
      'system',
    )
    expect(messageTypeOf({ kind: 'document', media: { base64: 'AA==' } })).toBe('document')
  })

  it('keeps a readable body for history', () => {
    expect(bodyOf({ kind: 'contact', displayName: 'Ana', vcard: 'v' })).toBe('Ana')
    expect(bodyOf({ kind: 'document', media: { base64: 'AA==' } })).toBeNull()
  })
})

describe('resolveMedia', () => {
  it('decodes base64 and enforces the size ceiling', async () => {
    const small = await resolveMedia(
      { base64: Buffer.from('hello').toString('base64'), mimeType: 'text/plain' },
      noPrivate,
    )
    expect(small.data.toString()).toBe('hello')

    const big = Buffer.alloc(2048).toString('base64')
    await expect(resolveMedia({ base64: big, mimeType: 'image/png' }, noPrivate)).rejects.toThrow(
      /limit/,
    )
  })

  /** The server fetches the URL, so a private address is an SSRF. */
  it('refuses private addresses unless the instance allows them', async () => {
    await expect(resolveMedia({ url: 'http://127.0.0.1/x.png' }, noPrivate)).rejects.toThrow()
    await expect(
      resolveMedia({ url: 'http://169.254.169.254/latest' }, noPrivate),
    ).rejects.toThrow()
  })

  it('downloads without following redirects, reads the type from the response and caps the size', async () => {
    let seenRedirect: RequestInit['redirect']
    const fetchImpl = (async (_url: URL, init?: RequestInit) => {
      seenRedirect = init?.redirect
      return new Response('png-bytes', { headers: { 'content-type': 'image/png; charset=binary' } })
    }) as unknown as typeof fetch

    const media = await resolveMedia(
      { url: 'https://files.example.com/files/recibo.png' },
      { maxBytes: 1024, fetchImpl, resolve: async () => ['93.184.216.34'] },
    )
    expect(seenRedirect).toBe('manual')
    expect(media).toMatchObject({ mimeType: 'image/png', fileName: 'recibo.png' })
    expect(media.data.toString()).toBe('png-bytes')

    const tooBig = (async () => new Response('x'.repeat(4096))) as unknown as typeof fetch
    await expect(
      resolveMedia(
        { url: 'https://files.example.com/big' },
        { maxBytes: 1024, fetchImpl: tooBig, resolve: async () => ['93.184.216.34'] },
      ),
    ).rejects.toThrow(/limit/)
  })

  it('a stored image becomes engine content with the bytes in place', async () => {
    const outbound = await toOutboundContent(
      {
        kind: 'image',
        media: { base64: Buffer.from('img').toString('base64'), mimeType: 'image/jpeg' },
        caption: 'c',
      },
      noPrivate,
    )
    expect(outbound).toMatchObject({
      kind: 'image',
      caption: 'c',
      media: { mimeType: 'image/jpeg' },
    })
  })
})

describe('message.received payload', () => {
  const row = {
    id: 'row',
    sessionId: 'sess',
    engineMessageId: 'ABC/1',
    chatId: '123@lid',
    chatIdAlt: '5511999998888@s.whatsapp.net',
    fromJid: '123@lid',
    fromJidAlt: '5511999998888@s.whatsapp.net',
    fromPhone: '5511999998888',
    pushName: 'Ana',
    type: 'image',
    body: 'almoço',
    quotedEngineMessageId: null,
    mediaRef: 'sealed',
    mediaMimeType: 'image/jpeg',
    mediaSize: 10,
    mediaFileName: null,
    mediaSha256: 'c2hh',
    fromHistory: true,
    occurredAt: new Date('2026-12-01T12:00:00Z'),
  }

  it('carries the resolved number and a download path, never the descriptor', () => {
    const payload = messageReceivedPayload(row, { redelivered: true })
    expect(payload).toMatchObject({
      fromPhone: '5511999998888',
      hasMedia: true,
      history: true,
      redelivered: true,
      // The stored row, not the sender-chosen WhatsApp id.
      media: { path: '/v1/sessions/sess/messages/row/media', mimeType: 'image/jpeg' },
    })
    expect(JSON.stringify(payload)).not.toContain('sealed')
  })

  it('announces no media once retention erased it', () => {
    expect(messageReceivedPayload({ ...row, mediaRef: null })).toMatchObject({
      hasMedia: false,
      media: null,
    })
  })
})

describe('safeFileName', () => {
  it('strips paths, quotes and control characters', () => {
    expect(safeFileName('../../etc/"passwd"\r\n', 'f.bin')).toBe('passwd')
    expect(safeFileName(null, 'f.bin')).toBe('f.bin')
    expect(safeFileName('C:\\temp\\nota.pdf', 'f.bin')).toBe('nota.pdf')
  })
})

/**
 * Opening integrations to the internal network is an administrator's choice;
 * `media.url` is something every operator key sends, and the server forwards
 * what it fetched over WhatsApp. One must not switch the other on.
 */
describe('media.url only ever reaches public addresses', () => {
  const env = (extra: Record<string, string>) =>
    loadEnv({
      DATABASE_URL: 'postgres://x@localhost/x',
      REDIS_URL: 'redis://localhost',
      ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
      COOKIE_SECRET: 'c'.repeat(32),
      ...extra,
    })

  it('stays closed whatever opens the integrations', async () => {
    const policy = mediaFetchPolicy(
      env({ NODE_ENV: 'development', ALLOW_PRIVATE_INTEGRATION_TARGETS: 'true' }),
    )
    await expect(resolveMedia({ url: 'http://10.0.0.5/recibo.png' }, policy)).rejects.toThrow(
      'inside this server',
    )
  })

  /**
   * The download holds a send slot: a URL that never answers used to keep it
   * for the 30 s default. Its own deadline (15 s, MEDIA_FETCH_TIMEOUT_MS)
   * gives the slot back.
   */
  it('gives up on a URL that never answers at its own deadline', async () => {
    expect(mediaFetchPolicy(env({})).timeoutMs).toBe(15_000)
    const policy = mediaFetchPolicy(env({ MEDIA_FETCH_TIMEOUT_MS: '1000' }))
    const hanging = ((_url: string | URL, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
      })) as unknown as typeof fetch
    const started = Date.now()
    await expect(
      resolveMedia(
        { url: 'https://cdn.example.com/never.jpg' },
        { ...policy, fetchImpl: hanging, resolve: async () => ['93.184.216.34'] },
      ),
    ).rejects.toThrow()
    expect(Date.now() - started).toBeLessThan(3000)
  })

  /** The allowlist names destinations for webhooks and integrations, never for media. */
  it('refuses a host on the private allowlist', async () => {
    const policy = mediaFetchPolicy(env({ PRIVATE_TARGET_ALLOWLIST: 'files.internal:80' }))
    await expect(
      resolveMedia(
        { url: 'http://files.internal/recibo.png' },
        { ...policy, resolve: async () => ['10.0.0.5'] },
      ),
    ).rejects.toThrow('inside this server')
  })

  it('refuses a redirect, even to a public address', async () => {
    const fetchImpl = (async () =>
      new Response(null, {
        status: 302,
        headers: { location: 'https://cdn.example.com/x.png' },
      })) as unknown as typeof fetch
    await expect(
      resolveMedia(
        { url: 'https://files.example.com/x.png' },
        { maxBytes: 1024, fetchImpl, resolve: async () => ['93.184.216.34'] },
      ),
    ).rejects.toThrow('does not follow')
  })
})
