import { BufferJSON, downloadMediaMessage, type WAMessage } from 'baileys'
import { descriptorToMessage, parseMediaDescriptor } from './mapping'

/**
 * Downloads and decrypts the media a descriptor points to.
 *
 * Needs no socket: the media key and the path are enough. That is what lets
 * any replica serve the download, not only the one holding the session. When
 * WhatsApp has already dropped the file from its CDN (404/410), the caller asks
 * the owner node for `refreshMedia` and tries again with the new descriptor.
 *
 * Baileys 7 checks the MAC on full downloads, so a truncated or tampered file
 * throws here instead of reaching the integrator.
 */
export async function downloadBaileysMedia(
  descriptor: string,
  limits: { maxBytes: number; signal?: AbortSignal },
): Promise<Buffer> {
  const message = descriptorToMessage(parseMediaDescriptor(descriptor))
  const stream = await downloadMediaMessage(message, 'stream', {
    options: { signal: limits.signal },
  })

  /*
   * Read with a ceiling, and stop the transfer the moment it is crossed: the
   * size was chosen by the sender, and buffering whatever arrives would let
   * any contact decide how much memory this process spends. The MAC is only
   * known at the end, so the bytes cannot go out before it — hence the cap.
   */
  const chunks: Buffer[] = []
  let total = 0
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      total += chunk.length
      if (total > limits.maxBytes) throw new MediaTooLargeError(limits.maxBytes)
      chunks.push(chunk)
    }
  } finally {
    if (total > limits.maxBytes || limits.signal?.aborted) stream.destroy()
  }
  return Buffer.concat(chunks)
}

export class MediaTooLargeError extends Error {
  constructor(readonly maxBytes: number) {
    super(`The media is larger than the ${maxBytes}-byte download limit.`)
    this.name = 'MediaTooLargeError'
  }
}

/** True when the error means the file is gone from the CDN and needs a re-upload. */
export function isExpiredMediaError(error: unknown): boolean {
  const status =
    (error as { output?: { statusCode?: number } })?.output?.statusCode ??
    (error as { status?: number })?.status
  if (status === 404 || status === 410) return true
  const text = error instanceof Error ? error.message : String(error)
  return /\b(404|410)\b|gone|not found/i.test(text)
}

/**
 * Asks the sender's phone to upload the file again and returns the updated
 * descriptor. Only works while the sender's device is reachable and the message
 * is recent; past that, the media is lost for good on WhatsApp's side too.
 */
export async function refreshMediaDescriptor(
  descriptor: string,
  reupload: (message: WAMessage) => Promise<WAMessage>,
): Promise<string> {
  const parsed = parseMediaDescriptor(descriptor)
  const updated = await reupload(descriptorToMessage(parsed))
  if (!updated.message) throw new Error('the re-upload returned no media')
  return JSON.stringify({ ...parsed, message: updated.message }, BufferJSON.replacer)
}
