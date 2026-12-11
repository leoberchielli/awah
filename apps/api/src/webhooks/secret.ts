import { decrypt, encrypt } from '../lib/crypto'

/**
 * Webhook signing secrets at rest.
 *
 * They used to sit in `webhooks.secret` in plain text while every other
 * credential here is encrypted: read access to the database alone was enough to
 * sign deliveries any receiver (ICSIS included) would accept as genuine. They
 * are now sealed with ENCRYPTION_KEY like the rest.
 *
 * Rows written before this are still plain text and keep working — a random
 * base64url token never has the `iv.tag.ciphertext` shape — and are sealed the
 * next time the subscription is written.
 */
export function sealWebhookSecret(secret: string, key: Buffer): string {
  return encrypt(secret, key)
}

export function openWebhookSecret(stored: string, key: Buffer): string {
  return stored.split('.').length === 3 ? decrypt(stored, key) : stored
}
