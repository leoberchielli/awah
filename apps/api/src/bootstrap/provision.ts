import { and, type Database, eq, schema, sql } from '@awah/db'
import { parseApiKey } from '../auth/api-key'
import { bootstrapWebhookEvents, type Env } from '../env'
import { hashToken, safeEqual } from '../lib/crypto'
import { assertPublicTarget, targetPolicy } from '../lib/net-guard'
import { slugify } from '../lib/slug'
import { openWebhookSecret, sealWebhookSecret } from '../webhooks/secret'

interface ProvisionLogger {
  info: (obj: object, msg: string) => void
}

export interface ProvisionResult {
  orgId: string | null
  apiKey: 'none' | 'created' | 'present'
  webhook: 'none' | 'created' | 'updated' | 'unchanged'
}

/** Any fixed number works: it only has to be the same on every replica. */
const ADVISORY_LOCK = 7_234_011

/**
 * Declarative provisioning: guarantees, at boot, the API key and the webhook
 * the environment describes.
 *
 * It exists for deployments where nobody opens the panel — a pipeline
 * generates the values and hands the same ones to the gateway and to the
 * system that calls it. Idempotent and safe on several replicas at once: a
 * transaction-scoped advisory lock serializes them, and every step looks
 * before it writes.
 *
 * It never weakens what is already there. A key with this prefix but another
 * secret is a conflict, not something to overwrite; a key that was revoked
 * stays revoked — whoever revoked it meant it, and resurrecting it from an
 * environment variable would undo a security decision in silence.
 */
export async function provisionFromEnv(
  db: Database,
  env: Env,
  logger: ProvisionLogger,
): Promise<ProvisionResult> {
  const token = env.AWAH_BOOTSTRAP_API_KEY
  if (!token) return { orgId: null, apiKey: 'none', webhook: 'none' }

  const parsed = parseApiKey(token)
  if (!parsed) throw new Error('AWAH_BOOTSTRAP_API_KEY is not a valid key.')

  const webhookUrl = env.AWAH_BOOTSTRAP_WEBHOOK_URL
  if (webhookUrl) {
    // Same rule as a webhook created through the API.
    await assertPublicTarget(webhookUrl, {
      ...targetPolicy(env),
      field: 'AWAH_BOOTSTRAP_WEBHOOK_URL',
    })
  }

  const result = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${ADVISORY_LOCK})`)

    const secretHash = hashToken(parsed.secret)
    let orgId: string
    let apiKey: ProvisionResult['apiKey']

    const [existing] = await tx
      .select({
        orgId: schema.apiKeys.orgId,
        secretHash: schema.apiKeys.secretHash,
        revokedAt: schema.apiKeys.revokedAt,
      })
      .from(schema.apiKeys)
      .where(eq(schema.apiKeys.prefix, parsed.prefix))
      .limit(1)

    if (existing) {
      if (!safeEqual(existing.secretHash, secretHash)) {
        throw new Error(
          'AWAH_BOOTSTRAP_API_KEY collides with an existing key that has the same prefix and a different secret. Generate a new value.',
        )
      }
      if (existing.revokedAt) {
        throw new Error(
          'AWAH_BOOTSTRAP_API_KEY was revoked. Generate a new value instead of reusing it.',
        )
      }
      orgId = existing.orgId
      apiKey = 'present'
    } else {
      const slug = slugify(env.AWAH_BOOTSTRAP_ORG_NAME)
      const [org] = await tx
        .select({ id: schema.orgs.id })
        .from(schema.orgs)
        .where(eq(schema.orgs.slug, slug))
        .limit(1)

      orgId =
        org?.id ??
        ((
          await tx
            .insert(schema.orgs)
            .values({ name: env.AWAH_BOOTSTRAP_ORG_NAME, slug })
            .returning({ id: schema.orgs.id })
        )[0]?.id as string)

      await tx.insert(schema.apiKeys).values({
        orgId,
        name: 'bootstrap (AWAH_BOOTSTRAP_API_KEY)',
        prefix: parsed.prefix,
        secretHash,
        role: env.AWAH_BOOTSTRAP_API_KEY_ROLE,
      })
      apiKey = 'created'
    }

    let webhook: ProvisionResult['webhook'] = 'none'
    const key = Buffer.from(env.ENCRYPTION_KEY, 'base64')
    if (webhookUrl && env.AWAH_BOOTSTRAP_WEBHOOK_SECRET) {
      const events = bootstrapWebhookEvents(env.AWAH_BOOTSTRAP_WEBHOOK_EVENTS)
      const [hook] = await tx
        .select({
          id: schema.webhooks.id,
          secret: schema.webhooks.secret,
          events: schema.webhooks.events,
          active: schema.webhooks.active,
          sessionScope: schema.webhooks.sessionScope,
        })
        .from(schema.webhooks)
        .where(and(eq(schema.webhooks.orgId, orgId), eq(schema.webhooks.url, webhookUrl)))
        .limit(1)

      if (!hook) {
        await tx.insert(schema.webhooks).values({
          orgId,
          url: webhookUrl,
          secret: sealWebhookSecret(env.AWAH_BOOTSTRAP_WEBHOOK_SECRET, key),
          events,
        })
        webhook = 'created'
      } else {
        const same =
          safeEqual(openWebhookSecret(hook.secret, key), env.AWAH_BOOTSTRAP_WEBHOOK_SECRET) &&
          hook.active &&
          hook.sessionScope === null &&
          hook.events.join(',') === events.join(',')
        if (same) {
          webhook = 'unchanged'
        } else {
          // The environment is the source of truth for this one subscription:
          // a rotated secret takes effect on the next boot.
          await tx
            .update(schema.webhooks)
            .set({
              secret: sealWebhookSecret(env.AWAH_BOOTSTRAP_WEBHOOK_SECRET, key),
              events,
              active: true,
              sessionScope: null,
              updatedAt: new Date(),
            })
            .where(eq(schema.webhooks.id, hook.id))
          webhook = 'updated'
        }
      }
    }

    return { orgId, apiKey, webhook }
  })

  logger.info(
    { orgId: result.orgId, apiKey: result.apiKey, webhook: result.webhook },
    'declarative provisioning applied',
  )
  return result
}
