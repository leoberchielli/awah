import { hostname } from 'node:os'
import { z } from 'zod'
import { parseApiKey } from './auth/api-key'
import { parseAllowlist } from './lib/net-guard'

/** Accepts the usual spellings of a boolean in an environment variable. */
const boolish = z
  .union([z.boolean(), z.string()])
  .transform((v) =>
    typeof v === 'boolean' ? v : ['1', 'true', 'yes', 'on'].includes(v.trim().toLowerCase()),
  )

/**
 * Marks a field optional, treating an empty string as absent.
 *
 * `.optional()` on its own only accepts `undefined`, and no orchestrator speaks
 * that language: Docker Compose, Kubernetes and GitHub Actions all turn an
 * unset variable into an empty string. This repository's `docker-compose.yml`
 * declares `PUBLIC_URL: ${PUBLIC_URL:-}` precisely to document the variable —
 * and with a plain `.optional()` that killed the process at boot with "Invalid
 * url" for anyone who had just downloaded the compose file and run
 * `docker compose up -d`.
 */
const optional = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess((v) => (typeof v === 'string' && v.trim() === '' ? undefined : v), schema.optional())

/*
 * Canonical base64 only. Node decodes leniently — a missing `=`, a trailing
 * newline, stray characters — so several spellings were the same key, and the
 * check against the published development keys, an exact string match, let
 * them through in production.
 */
const base64Key = (bytes: number) =>
  z.string().refine((v) => {
    const decoded = Buffer.from(v, 'base64')
    return decoded.length === bytes && decoded.toString('base64') === v
  }, `must be ${bytes} bytes encoded in canonical base64 (openssl rand -base64 ${bytes})`)

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().max(65535).default(2900),
  HOST: z.string().min(1).default('0.0.0.0'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  /**
   * This replica's identity in the cluster. It is the value written to
   * `sessions.owner_node_id` when this replica takes the lease on a session
   * (§4.4).
   */
  NODE_ID: optional(z.string().min(1)),

  DATABASE_URL: z.string().min(1),
  DATABASE_POOL_MAX: z.coerce.number().int().positive().default(10),
  REDIS_URL: z.string().min(1),

  ENCRYPTION_KEY: base64Key(32),
  COOKIE_SECRET: z.string().min(32, 'use at least 32 characters'),

  /**
   * The instance's public address, with scheme. Used to build the URL Meta has
   * to register, and to point the docs' "Try it" at the right place. Empty, the
   * API assumes `http://localhost:PORT` — right on a laptop, wrong behind any
   * proxy.
   */
  PUBLIC_URL: optional(z.string().url()).transform((value) => value?.replace(/\/+$/, '')),

  /**
   * Whether the `X-Forwarded-*` headers can be trusted.
   *
   * Trusting them with no proxy in front is a hole: the per-IP rate limit uses
   * `request.ip`, and with this on any client picks its own IP through the
   * header and escapes the limit by changing the value on every request.
   * Accepts `false` (the default), `true`, or a list of addresses / CIDRs —
   * which is the only genuinely safe option behind a proxy.
   *
   * A hop count is refused. Trusting "the N closest hops" cannot tell the
   * proxy from a client talking to the server directly, which then forges
   * X-Forwarded-For with enough hops; fastify 5.12 stopped honouring it (it
   * now trusts nothing), and a number that silently means "no proxy" is a
   * misconfiguration better caught at boot.
   */
  TRUST_PROXY: z
    .union([z.boolean(), z.string()])
    .default(false)
    .transform((value, ctx): boolean | string => {
      if (typeof value === 'boolean') return value
      const text = value.trim()
      if (['1', 'true', 'yes', 'on'].includes(text.toLowerCase())) return true
      if (['', '0', 'false', 'no', 'off'].includes(text.toLowerCase())) return false
      if (/^\d+$/.test(text)) {
        ctx.addIssue({
          code: 'custom',
          message:
            "a hop count is not accepted: give the proxy's address or CIDR (e.g. 10.0.0.0/8) — counting hops lets a direct client forge X-Forwarded-For",
        })
        return z.NEVER
      }
      return text
    }),

  /**
   * Ceiling on the request body. Fastify's default is 1 MiB and it does the
   * job: a text send comes nowhere near it, and a high ceiling invites memory
   * exhaustion.
   */
  BODY_LIMIT_BYTES: z.coerce
    .number()
    .int()
    .min(1024)
    .max(64 * 1024 * 1024)
    .default(1_048_576),

  /**
   * Ceiling on a send that carries media in base64. Applies only to
   * `POST /v1/sessions/:id/messages`, so every other route keeps the 1 MiB
   * default. 24 MiB fits a 16 MiB file plus the base64 overhead.
   */
  MEDIA_BODY_LIMIT_BYTES: z.coerce
    .number()
    .int()
    .min(1024)
    .max(128 * 1024 * 1024)
    .default(24 * 1024 * 1024),

  /**
   * Largest media file the gateway fetches from a URL or accepts in base64.
   * WhatsApp itself caps images and video at 16 MiB and documents at 100 MiB.
   */
  MEDIA_MAX_BYTES: z.coerce
    .number()
    .int()
    .min(1024)
    .max(100 * 1024 * 1024)
    .default(16 * 1024 * 1024),

  /**
   * Largest received media file the download route serves.
   *
   * The file is chosen by whoever sent it, and the route holds it decrypted in
   * memory until the MAC is checked — the size a stranger picks must not be
   * the memory this process spends. Checked against the size the sender
   * declared before anything is fetched, and again on the bytes as they come.
   */
  MEDIA_DOWNLOAD_MAX_BYTES: z.coerce
    .number()
    .int()
    .min(1024)
    .max(2 * 1024 * 1024 * 1024)
    .default(100 * 1024 * 1024),
  /**
   * Deadline for downloading a `media.url` at send time. The download holds a
   * send slot, so it is short: a URL that never answers frees the slot.
   */
  MEDIA_FETCH_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(15_000),
  /** Deadline for fetching and decrypting one received media file. */
  MEDIA_DOWNLOAD_TIMEOUT_MS: z.coerce.number().int().min(1000).max(600_000).default(60_000),

  /**
   * Days of history sync kept after pairing or reconnecting. It is what makes
   * redelivery possible after an outage; zero turns it off.
   */
  HISTORY_SYNC_DAYS: z.coerce.number().int().min(0).max(90).default(14),

  SESSION_TTL_HOURS: z.coerce.number().int().positive().default(168),

  /**
   * Whether `POST /v1/auth/register` may create the first organization.
   *
   * On by default, and that is not a loosening: the route closes itself the
   * moment any organization exists, so what this flag gates is the bootstrap of
   * an instance that is still empty — nothing else reads it.
   *
   * It defaulted to `false`, and the only thing standing between a new user and
   * a dead end was one line in this repository's `docker-compose.yml`. Anyone
   * arriving by another door — `docker run` on the published image, a PaaS
   * template, a Kubernetes manifest, a compose file of their own — got an
   * instance that showed the setup screen and refused every submission, with no
   * invite path to fall back on because invites need an account that cannot be
   * created yet. The variable is named in no document, so there was nothing to
   * find either.
   *
   * Set it to `false` to shut the door explicitly — on an instance that is
   * already initialized it changes nothing.
   */
  ALLOW_OPEN_REGISTRATION: boolish.default(true),

  /**
   * The WhatsApp engine's log, kept apart from the API's. Baileys is extremely
   * verbose at debug level — staying silent by default keeps it from drowning
   * the application log, and raising it to 'debug' is the first thing to do
   * when a session refuses to pair.
   */
  ENGINE_LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    .default('silent'),

  /** Reconnect attempts before the manager gives up on a session. */
  MAX_RECONNECT_ATTEMPTS: z.coerce.number().int().positive().max(100).default(10),

  // ---- send scheduler ----
  OUTBOX_POLL_MS: z.coerce.number().int().min(50).max(60_000).default(250),
  OUTBOX_BATCH_SIZE: z.coerce.number().int().positive().max(500).default(25),
  /** A send stuck in 'sending' longer than this came from a dead process. */
  OUTBOX_STUCK_AFTER_MS: z.coerce.number().int().positive().default(120_000),
  /** Delivery attempts before the message goes to the DLQ. */
  OUTBOX_MAX_ATTEMPTS: z.coerce.number().int().positive().max(50).default(5),

  // ---- webhooks ----
  WEBHOOK_POLL_MS: z.coerce.number().int().min(100).max(60_000).default(1000),
  WEBHOOK_BATCH_SIZE: z.coerce.number().int().positive().max(200).default(20),
  WEBHOOK_TIMEOUT_MS: z.coerce.number().int().positive().max(120_000).default(10_000),
  /**
   * How deep the retry ladder goes before a delivery is declared dead.
   *
   * Eight attempts with exponential backoff spans hours, which is right for a
   * receiver that is down for the afternoon and wrong for anyone trying to
   * observe the dead queue — including this project's own verification script,
   * which could not reach that path at all while the depth was fixed in the
   * table default.
   */
  WEBHOOK_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(50).default(8),
  /**
   * Subscriptions one organization may have. Each one is a delivery per
   * event, so this bounds how much of the dispatcher a single tenant can ask for.
   */
  WEBHOOK_MAX_PER_ORG: z.coerce.number().int().positive().max(1000).default(25),
  /**
   * Share of a node's delivery slots (WEBHOOK_BATCH_SIZE) one organization may
   * hold across replicas, and share kept for organizations with nothing in
   * flight — the same rules as the send slots. A single-tenant installation
   * can raise WEBHOOK_ORG_SHARE to 1.
   */
  WEBHOOK_ORG_SHARE: z.coerce.number().gt(0).max(1).default(0.2),
  WEBHOOK_RESERVE_SHARE: z.coerce.number().min(0).lt(1).default(0.2),

  /** Concurrent sends per node. Human jitter holds each one for seconds. */
  OUTBOX_MAX_CONCURRENT: z.coerce.number().int().positive().max(1000).default(50),
  /**
   * Share of a node's send slots one organization may hold, counted across
   * replicas (0.2 = a fifth of OUTBOX_MAX_CONCURRENT, rounded up), and share
   * kept for organizations with nothing in flight. Together with serving the
   * organization that waited longest first, no set of tenants keeps a
   * newcomer waiting while a reserved slot is free.
   */
  OUTBOX_ORG_SHARE: z.coerce.number().gt(0).max(1).default(0.2),
  OUTBOX_RESERVE_SHARE: z.coerce.number().min(0).lt(1).default(0.2),
  /** Most sends one session may have in flight, across replicas. */
  OUTBOX_MAX_INFLIGHT_PER_SESSION: z.coerce.number().int().positive().max(1000).default(10),

  // ---- integrations (Chatwoot, Typebot, HTTP) on incoming messages ----
  /** Incoming messages with the integrations at once, on the node and per organization. */
  INTEGRATION_MAX_INFLIGHT: z.coerce.number().int().positive().max(1000).default(32),
  INTEGRATION_MAX_INFLIGHT_PER_ORG: z.coerce.number().int().positive().max(1000).default(8),
  /** Messages waiting for a turn; past these the forward is dropped and logged. */
  INTEGRATION_QUEUE_MAX: z.coerce.number().int().positive().max(100_000).default(1000),
  INTEGRATION_QUEUE_MAX_PER_ORG: z.coerce.number().int().positive().max(100_000).default(100),
  /** Deadline of each call to an integration; caps the HTTP connector's own setting. */
  INTEGRATION_TIMEOUT_MS: z.coerce.number().int().min(500).max(60_000).default(10_000),
  /** Share of the integration turns only an organization with nothing in flight may take. */
  INTEGRATION_RESERVE_SHARE: z.coerce.number().min(0).lt(1).default(0.2),

  /** How often to purge content the retention policy has expired. */
  RETENTION_SWEEP_MS: z.coerce.number().int().positive().default(600_000),

  // ---- cluster ----
  /** How long ownership of a session lives. Expired, another node may take it. */
  LEASE_TTL_MS: z.coerce.number().int().min(3000).max(120_000).default(15_000),
  /** Ownership renewal. Has to be well under the TTL. */
  LEASE_RENEW_MS: z.coerce.number().int().min(1000).max(60_000).default(5000),
  /** How often to sweep for orphaned sessions and take them over. */
  FAILOVER_SCAN_MS: z.coerce.number().int().min(1000).max(300_000).default(10_000),
  FAILOVER_BATCH_SIZE: z.coerce.number().int().positive().max(100).default(5),
  /** How long to wait for the answer to a command routed to another node. */
  COMMAND_TIMEOUT_MS: z.coerce.number().int().min(1000).max(60_000).default(10_000),

  // ---- telemetry ----
  /**
   * Protects the /metrics endpoint. Without it, anyone who reaches the port
   * reads message volume, session count and operational health.
   */
  METRICS_TOKEN: optional(z.string().min(16)),
  /** How often the hourly aggregates get materialized. */
  AGGREGATOR_INTERVAL_MS: z.coerce.number().int().min(10_000).default(300_000),
  /** Hours recomputed on each pass, to absorb late ACKs and retries. */
  AGGREGATOR_LOOKBACK_HOURS: z.coerce.number().int().min(1).max(168).default(6),

  // ---- risk engine ----
  /**
   * Turns the engine off completely. Only use this with a throwaway number:
   * without it the gateway fires at the queue's top speed, which is exactly
   * the behavior that gets a number banned.
   */
  RISK_ENGINE_ENABLED: boolish.default(true),

  // ---- simulator ----
  /**
   * Allows sessions on the `simulator` engine, which is not a WhatsApp client.
   *
   * It exists so the delivery funnel, the risk engine under load and failover
   * with a connected session can be exercised without a paired phone. The flag
   * refuses to boot under `NODE_ENV=production`, and that refusal is the whole
   * point: a fake engine left on in production accepts every send, reports
   * every one delivered, and puts nothing on anybody's phone. That failure is
   * silent, looks healthy on the dashboard, and is only discovered by the
   * customer who never got an answer.
   */
  SIMULATOR_ENABLED: boolish.default(false),

  /**
   * Every private address open to webhooks and integrations. A development
   * shortcut only: production refuses to boot with it on, and an internal
   * destination is named in PRIVATE_TARGET_ALLOWLIST instead.
   */
  ALLOW_PRIVATE_INTEGRATION_TARGETS: boolish.default(false),

  /**
   * The internal destinations webhooks and integrations may reach, as exact
   * `host:port` pairs separated by commas — `app:3000,n8n:5678`. No
   * wildcards, no CIDR: a private address is accepted only when the URL's
   * host and port (explicit, or the scheme's default) match an entry exactly.
   * Never applies to `media.url`, which only ever reaches public addresses.
   */
  PRIVATE_TARGET_ALLOWLIST: z
    .string()
    .default('')
    .transform((raw, ctx) => {
      try {
        return parseAllowlist(raw)
      } catch (error) {
        ctx.addIssue({ code: 'custom', message: (error as Error).message })
        return z.NEVER
      }
    }),

  /**
   * Key that seals what the replicas exchange through Redis (commands,
   * replies, the pairing QR). Optional: without it a key is derived from
   * ENCRYPTION_KEY with HKDF, which every replica already shares. Set it to
   * rotate the bus key on its own.
   */
  CLUSTER_SECRET: optional(z.string().min(32, 'use at least 32 characters')),

  // ---- declarative provisioning ----
  /**
   * An API key the instance guarantees at boot, for deployments where no one
   * opens the panel: a pipeline generates the value, hands the same one to the
   * gateway and to the system that calls it, and both come up ready. Format
   * `awah_<prefix hex>_<secret>`, secret of at least 32 characters. The key is
   * stored hashed like any other; the variable is the only clear copy.
   */
  AWAH_BOOTSTRAP_API_KEY: optional(z.string().min(1)),
  AWAH_BOOTSTRAP_API_KEY_ROLE: z.enum(['operator', 'admin']).default('admin'),
  /** Organization that owns the bootstrap key and webhook; created when missing. */
  AWAH_BOOTSTRAP_ORG_NAME: z.string().min(2).max(80).default('Default'),
  /** A webhook the instance guarantees at boot, in the bootstrap organization. */
  AWAH_BOOTSTRAP_WEBHOOK_URL: optional(z.string().url()),
  AWAH_BOOTSTRAP_WEBHOOK_SECRET: optional(z.string().min(32, 'use at least 32 characters')),
  AWAH_BOOTSTRAP_WEBHOOK_EVENTS: z.string().default('message.received,session.status'),

  // ---- demo ----
  /**
   * Turns the instance into a public demo.
   *
   * It is the only thing that lifts the production ban on `SIMULATOR_ENABLED`,
   * and it earns that by removing the reason for the ban. What makes a fake
   * engine dangerous in production is silence: sends are accepted, everything
   * reports delivered, and nothing reaches a phone. In demo mode the instance
   * says what it is on the login screen, on `/v1/auth/bootstrap`, on
   * `/v1/auth/me` and in a banner across the top of every panel — and it
   * refuses to open a session on any engine other than the simulator, so no
   * real number is ever paired against a published key.
   *
   * Everything else stays real: the same queue, the same risk engine, the same
   * ACK reconciliation, the same webhooks.
   */
  DEMO_MODE: boolish.default(false),

  /**
   * The demo's fixed credentials, published on the login screen.
   *
   * They cannot be changed from inside the instance — that is the point of a
   * demo everyone shares — and the guard in `demo/guard.ts` refuses any request
   * that would remove the account, demote it or take the organization away.
   */
  DEMO_EMAIL: z.string().email().default('admin@awah.demo'),
  DEMO_PASSWORD: z.string().min(1).default('admin'),

  /**
   * How often the demo goes back to its baseline. Zero switches the reset off.
   *
   * A public instance where anyone signs in as owner accumulates whatever
   * visitors leave behind — deleted sessions, revoked keys, an organization
   * renamed to something unrepeatable. The reset is what lets the next visitor
   * find the same demo the README describes.
   */
  DEMO_RESET_MINUTES: z.coerce.number().int().min(0).max(10_080).default(180),

  // ---- dashboard ----
  /**
   * Where the panel's files live. Empty, the API looks in `public`,
   * `../web/dist` and `apps/web/dist`, in that order, and starts without a
   * panel if it finds none — the API is useful on its own.
   */
  DASHBOARD_DIR: optional(z.string().min(1)),
})

export type Env = z.infer<typeof envSchema> & { NODE_ID: string }

/**
 * Secrets this repository ships for development.
 *
 * They sit in the docker-compose file and in .env.example, which means anyone
 * who reads the project can forge a session cookie and decrypt the auth state
 * of whoever started up with them. In production the process refuses to be
 * born.
 */
/*
 * These exact strings also live in `docker-compose.yml`, `.github/workflows/ci.yml`
 * and `test/hardening.test.ts`. Nothing type-checks that coupling: change one
 * side alone and the guard quietly stops covering the secret it was written for.
 */
const DEV_SECRETS = new Set([
  'YXdhaC1kZXYta2V5LW5vdC1mb3ItcHJvZHVjdGlvbiE=',
  'awah-dev-cookie-secret-change-before-production',
  'YXdhaC1jaS1rZXktbm90LWZvci1wcm9kdWN0aW9uISE=',
  'awah-ci-cookie-secret-do-not-use-in-production',
])

/**
 * The public demo's secrets, published on purpose in docker-compose.demo.yml.
 * Accepted only by an instance that declares itself a demo.
 */
const DEMO_SECRETS = new Set([
  'YXdhaC1kZW1vLWtleS1wdWJsaWMtbm90LXNlY3JldCE=',
  'awah-demo-cookie-secret-published-on-purpose',
])

/** Compares keys by their bytes, so another spelling of a published key is still it. */
const sameKeyBytes = (a: string, b: string) =>
  Buffer.from(a, 'base64').equals(Buffer.from(b, 'base64'))

function isPublished(name: 'ENCRYPTION_KEY' | 'COOKIE_SECRET', value: string, demo: boolean) {
  const published = demo ? [...DEV_SECRETS] : [...DEV_SECRETS, ...DEMO_SECRETS]
  return published.some((secret) =>
    name === 'ENCRYPTION_KEY' ? sameKeyBytes(value, secret) : value.trim() === secret,
  )
}

/**
 * Validates the environment once, at boot. Invalid configuration kills the
 * process now instead of turning into an obscure error in the middle of a send.
 */
const BOOTSTRAP_EVENTS = new Set([
  '*',
  'message.received',
  'message.sent',
  'message.status',
  'message.failed',
  'session.status',
])

/**
 * Provisioning settings that only make sense together. Checked at boot so a
 * typo becomes an error on the first line of the log, not a webhook that never
 * arrives.
 */
function assertBootstrapConfig(env: z.infer<typeof envSchema>): void {
  const key = env.AWAH_BOOTSTRAP_API_KEY
  if (key) {
    const parsed = parseApiKey(key)
    if (!parsed || parsed.secret.length < 32) {
      throw new Error(
        'AWAH_BOOTSTRAP_API_KEY must look like awah_<prefix hex>_<secret>, with a secret of at least 32 characters.',
      )
    }
  }

  const hasUrl = Boolean(env.AWAH_BOOTSTRAP_WEBHOOK_URL)
  if (hasUrl !== Boolean(env.AWAH_BOOTSTRAP_WEBHOOK_SECRET)) {
    throw new Error('AWAH_BOOTSTRAP_WEBHOOK_URL and AWAH_BOOTSTRAP_WEBHOOK_SECRET go together.')
  }
  if (hasUrl && !key) {
    throw new Error(
      'AWAH_BOOTSTRAP_WEBHOOK_URL needs AWAH_BOOTSTRAP_API_KEY: the webhook belongs to the organization the key provisions.',
    )
  }

  const unknown = bootstrapWebhookEvents(env.AWAH_BOOTSTRAP_WEBHOOK_EVENTS).filter(
    (event) => !BOOTSTRAP_EVENTS.has(event),
  )
  if (unknown.length > 0) {
    throw new Error(`AWAH_BOOTSTRAP_WEBHOOK_EVENTS has unknown events: ${unknown.join(', ')}`)
  }
}

export function bootstrapWebhookEvents(raw: string): string[] {
  return raw
    .split(',')
    .map((event) => event.trim())
    .filter(Boolean)
}

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = envSchema.safeParse(source)

  if (!parsed.success) {
    const problems = parsed.error.issues
      .map((issue) => `  ${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('\n')
    throw new Error(`Invalid environment configuration:\n${problems}`)
  }

  const env = {
    ...parsed.data,
    NODE_ID: parsed.data.NODE_ID ?? hostname(),
  }

  assertBootstrapConfig(env)

  /*
   * A demo with no engine is a login screen over an empty database. Enabling
   * the simulator on its own is legitimate — that is what the load script uses
   * — but the other direction is always a mistake, and it is cheaper to say so
   * at boot than to let someone find out from a session that never connects.
   */
  if (env.DEMO_MODE && !env.SIMULATOR_ENABLED) {
    throw new Error(
      [
        'DEMO_MODE is on and SIMULATOR_ENABLED is off.',
        'The demo has no phone to pair: its sessions run on the simulator, and',
        'without it nothing in the panel would ever connect. Set',
        'SIMULATOR_ENABLED=true.',
      ].join('\n'),
    )
  }

  /*
   * A public demo cannot be the exception that reaches the private network: it
   * hands owner credentials to anyone who opens the page, and the connector's
   * test button returns the body of whatever it fetched.
   */
  if (env.DEMO_MODE && env.ALLOW_PRIVATE_INTEGRATION_TARGETS) {
    throw new Error(
      [
        'DEMO_MODE and ALLOW_PRIVATE_INTEGRATION_TARGETS are both on.',
        'Everyone who opens a demo signs in as owner, and the HTTP connector',
        'shows the body of whatever it fetches. Together those two turn the',
        'instance into a proxy into its own network.',
      ].join('\n'),
    )
  }

  /*
   * The session steps down a fifth of the TTL (at most 3 s) before the lease
   * could expire, and a renewal may take up to one interval to answer. With
   * renewals slower than a third of the TTL a healthy session misses its own
   * deadline — 15000/13000 dropped every one of them.
   */
  if (env.LEASE_RENEW_MS * 3 > env.LEASE_TTL_MS) {
    throw new Error(
      [
        `LEASE_RENEW_MS (${env.LEASE_RENEW_MS}) has to be at most a third of LEASE_TTL_MS (${env.LEASE_TTL_MS}).`,
        'Slower renewals let a healthy session reach its own step-down deadline.',
        'The defaults are 15000 and 5000.',
      ].join('\n'),
    )
  }

  if (env.NODE_ENV === 'production' && env.ALLOW_PRIVATE_INTEGRATION_TARGETS) {
    throw new Error(
      [
        'ALLOW_PRIVATE_INTEGRATION_TARGETS=true is not accepted in production.',
        'It opened every private address — loopback, the LAN, cloud metadata — to',
        'every webhook and integration URL. Name the internal destinations instead,',
        'as exact host:port pairs: PRIVATE_TARGET_ALLOWLIST=app:3000,n8n:5678.',
      ].join('\n'),
    )
  }

  if (env.NODE_ENV === 'production') {
    const weak = (
      [
        ['ENCRYPTION_KEY', env.ENCRYPTION_KEY],
        ['COOKIE_SECRET', env.COOKIE_SECRET],
      ] as const
    )
      .filter(([name, value]) => isPublished(name, value, env.DEMO_MODE))
      .map(([name]) => name)

    /*
     * DEMO_MODE is the one way past this, and it is not a bypass: it turns the
     * silence into an announcement. The instance declares itself a demo on the
     * login screen, in the API and in a banner over every panel, and refuses
     * every engine but the simulator. What the ban protects against — a fake
     * engine nobody knows is fake — cannot happen there.
     */
    if (env.SIMULATOR_ENABLED && !env.DEMO_MODE) {
      throw new Error(
        [
          'SIMULATOR_ENABLED is on and NODE_ENV is production.',
          'The simulator is not a WhatsApp client: it accepts every send and',
          'reports it delivered without anything reaching a phone. Nothing in',
          'the dashboard would look wrong.',
          'A public demo is the exception, and it has to say so: DEMO_MODE=true.',
        ].join('\n'),
      )
    }

    if (weak.length > 0) {
      throw new Error(
        [
          `These are the development secrets, published in this repository: ${weak.join(', ')}.`,
          'Generate your own before exposing the instance:',
          '  ENCRYPTION_KEY: openssl rand -base64 32',
          '  COOKIE_SECRET:  openssl rand -base64 48',
        ].join('\n'),
      )
    }
  }

  /*
   * Without the token, /metrics hands per-session counters of every org —
   * session ids included — to anyone who reaches the port.
   */
  if (env.NODE_ENV === 'production' && !env.METRICS_TOKEN && !env.DEMO_MODE) {
    throw new Error(
      [
        'METRICS_TOKEN is required in production.',
        'Without it /metrics answers anyone who reaches the port with message volume and',
        'per-session counters. Generate one: openssl rand -hex 24',
      ].join('\n'),
    )
  }

  return env
}
