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
export async function downloadBaileysMedia(descriptor: string): Promise<Buffer> {
  const message = descriptorToMessage(parseMediaDescriptor(descriptor))
  return downloadMediaMessage(message, 'buffer', {})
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
