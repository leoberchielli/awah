import { Readable } from 'node:stream'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  chunks: [] as Buffer[],
  options: undefined as unknown,
  stream: null as Readable | null,
}))

vi.mock('baileys', async (original) => {
  const actual = await original<typeof import('baileys')>()
  return {
    ...actual,
    downloadMediaMessage: vi.fn(async (_message: unknown, _type: string, options: unknown) => {
      state.options = options
      state.stream = Readable.from(state.chunks)
      return state.stream
    }),
  }
})

const { downloadBaileysMedia, MediaTooLargeError } = await import('../src/engines/baileys/media')
const { contentDisposition } = await import('../src/modules/chats/routes')

const descriptor = JSON.stringify({
  type: 'image',
  key: { remoteJid: '5511@s.whatsapp.net', id: 'X' },
  message: { imageMessage: { url: 'https://mmg.whatsapp.net/x', mediaKey: 'a' } },
})

/**
 * The file is the sender's choice. Without a ceiling the API held all of it in
 * memory, decrypted, whatever size a contact decided to send.
 */
describe('received media download', () => {
  beforeEach(() => {
    state.chunks = []
    state.options = undefined
    state.stream = null
  })

  it('returns the file when it fits', async () => {
    state.chunks = [Buffer.from('abc'), Buffer.from('def')]
    const data = await downloadBaileysMedia(descriptor, { maxBytes: 10 })
    expect(data.toString()).toBe('abcdef')
  })

  it('stops the transfer as soon as the ceiling is crossed', async () => {
    state.chunks = Array.from({ length: 50 }, () => Buffer.alloc(1024, 1))
    await expect(downloadBaileysMedia(descriptor, { maxBytes: 4096 })).rejects.toBeInstanceOf(
      MediaTooLargeError,
    )
    expect(state.stream?.destroyed).toBe(true)
  })

  it('hands the abort signal to the fetch, so a client that leaves stops it', async () => {
    const controller = new AbortController()
    state.chunks = [Buffer.from('x')]
    await downloadBaileysMedia(descriptor, { maxBytes: 10, signal: controller.signal })
    expect(state.options).toMatchObject({ options: { signal: controller.signal } })
  })
})

describe('Content-Disposition', () => {
  it('carries a name outside Latin-1 without breaking the header', () => {
    const header = contentDisposition('Relatório – março.pdf')
    expect(header).toBe(
      `attachment; filename="Relat_rio _ mar_o.pdf"; filename*=UTF-8''Relat%C3%B3rio%20%E2%80%93%20mar%C3%A7o.pdf`,
    )
    // Node accepts it as a header value: only Latin-1 is allowed there.
    expect(/^[\x20-\xff]*$/.test(header)).toBe(true)
  })

  it('neutralises quotes in the ASCII form', () => {
    expect(contentDisposition('a"b.pdf')).toContain('filename="a_b.pdf"')
  })
})
