# Taking it to production

*[Português](production.pt-BR.md)*

The README teaches you how to bring it up. This document is about bringing it up
and not regretting it.

## Before you open the port

The API enforces the first three on its own. The rest it has no way to enforce.

**Your own secrets.** Under `NODE_ENV=production` the process refuses to boot with
this repository's development values — they are in `docker-compose.yml` and in
`.env.example`, and whoever reads them forges a session cookie and decrypts the
auth state of every session.

```bash
openssl rand -base64 32
```

```bash
openssl rand -base64 48
```

**`METRICS_TOKEN` set.** Without it, `/metrics` hands message volume, session
count and the health of the operation to anyone who reaches the port. The API
warns at boot when it is missing.

**`TRUST_PROXY` matching your topology.** The default is `false`, and that is the
right value when there is no proxy. With a proxy in front, prefer the CIDR list:

```bash
TRUST_PROXY=10.0.0.0/8,172.16.0.0/12
```

`TRUST_PROXY=true` works, but it trusts `X-Forwarded-For` coming from anywhere.
If someone reaches the application port without going through the proxy, they
pick their own IP on every request and never hit the rate limit. A hop count
(`TRUST_PROXY=2`) is refused at boot: it cannot tell the proxy from a direct
client, and fastify no longer honours it.

**Postgres and Redis off the internet.** `docker-compose.yml` publishes neither,
and both require a password from `.env` (`POSTGRES_PASSWORD`, `REDIS_PASSWORD`).
Only the development override publishes them, on 127.0.0.1. An instance created
before this used the fixed password `awah`: Postgres keeps the password it was
initialized with, so either set `POSTGRES_PASSWORD=awah` for that volume or
change it with `ALTER USER awah PASSWORD '…'` before upgrading.

**Internal receivers named exactly.** Webhooks and integrations reach only
public addresses, checked at every request and pinned to the address that was
checked. When the receiver is internal — the system you integrate, on the same
Docker network — name it as an exact `host:port`:

```bash
PRIVATE_TARGET_ALLOWLIST=app:3000
```

No wildcards, no CIDR; the same host on another port is refused, and
`media.url` never reaches private addresses whatever this says (send internal
files as base64). `ALLOW_PRIVATE_INTEGRATION_TARGETS=true` opened every private
address; production refuses to boot with it.

**`ALLOW_OPEN_REGISTRATION` shut once setup is done.** It is on by default, and
it has to be: without it the setup screen refuses the only organization anyone
could create, and an instance that has never been initialized has no invitation
to fall back on. What that leaves open is one window — between the port opening
and the first organization existing, whoever reaches it first becomes the owner.
The route closes itself the moment the organization exists, so setting this to
`false` afterwards changes nothing operationally; do it anyway, and the window
never reopens if the database is ever restored empty.

```bash
ALLOW_OPEN_REGISTRATION=false
```

**The data lives in named volumes** (`awah_awah-postgres`, `awah_awah-redis`),
not in folders of the repository — whoever downloaded only the compose file has
no repository at all. The backup comes out of `awah_awah-postgres`, and that is
what has to survive any `docker compose down`. **Never use `down -v`**: the flag
deletes the volumes, and with them the auth state of every session.

## The loss that hurts

A Postgres backup is not about messages — it is about **`session_auth` and
`session_signal_keys`**. Losing those two tables means re-pairing every number by
hand, one handset at a time.

```bash
docker compose exec -T postgres pg_dump -U awah --format=custom awah > awah-$(date +%F).dump
```

Restore into an empty database now and then and bring the API up pointing at it.
A backup that has never been restored is a hypothesis, not a backup.

**`ENCRYPTION_KEY` is part of the backup.** The dump carries the auth state
encrypted; without the key, it is noise. Keep the key where the dump is not, and
do not rotate it without a plan — there is no automatic re-encryption today, and
changing the key makes every session unreadable.

Redis needs no backup. It holds leases, budgets and QR codes — all rebuildable.
Losing Redis costs a failover, not a session.

## TLS and proxy

AWAH speaks HTTP. HTTPS is spoken by whatever sits in front of it.

```nginx
server {
  listen 443 ssl http2;
  server_name awah.yourcompany.com;

  # The QR and the dashboard tolerate it fine; what does not is a short webhook timeout.
  proxy_read_timeout 65s;

  location / {
    proxy_pass http://127.0.0.1:2900;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
  }
}
```

With that in place, set in the API's environment:

```bash
PUBLIC_URL=https://awah.yourcompany.com
TRUST_PROXY=127.0.0.1
NODE_ENV=production
```

`PUBLIC_URL` is not cosmetic: it is where the absolute URL comes from — the one
Meta needs registered as the webhook, and the address the interactive
documentation uses.

## Multiple replicas

Point them all at the same Postgres and the same Redis. There is no primary node,
and they all run the same code.

```yaml
services:
  api:
    image: awah-api
    environment:
      NODE_ID: ${HOSTNAME}
      # ... the rest identical on all of them
    deploy:
      replicas: 3
```

**A unique `NODE_ID` per replica.** Left empty, it comes from the hostname —
which is already unique on Kubernetes and on Swarm, and is not on a careless
`docker compose up --scale`. Two replicas with the same `NODE_ID` contend for the
same lease, and one of them thinks it is the owner when it is not.

**The load balancer does not need sticky sessions.** Commands that require a live
socket travel to the owning node over pub/sub; the QR is published to Redis and
read by any replica.

**Size by session count, not by HTTP traffic.** Each Baileys session is an open
WebSocket with crypto state in memory. That is the number that matters.

## Updating

```bash
docker compose pull && docker compose up -d
```

The `migrate` service runs before the API and it is what applies the migrations —
the API only comes up after it finishes successfully. Migrations are additive and
new code tolerates an old schema for one version; the reverse does not hold, so
never run an old image against an already-migrated database.

**Pin the version in production.** The compose default is `latest`, which is
convenient for experimenting and bad for operating — a `docker compose pull` can
bring in a version you never reviewed.

```bash
AWAH_IMAGE=ghcr.io/leoberchielli/awah:1.0.0
```

`GET /health` returns the version and the commit that are running, so there is no
doubt about what is live.

**Upgrading across migrations 0009–0013 (security release).** These change
the unique keys the code writes against, so for this one upgrade:

1. **Stop every replica before `migrate` runs.** An older replica still running
   after 0009/0012 writes with `ON CONFLICT` on keys that no longer exist and
   fails with `42P10` — every inbound message and every send it handles is
   lost until it is replaced. Rolling updates do not apply here.
2. **Plan a maintenance window on large databases.** 0009 builds two unique
   indexes and one plain index on `messages` and backfills `from_jid`; 0010
   updates `messages` too. Both lock the table while they run.
3. **0010 does not undo what the old bug already did.** Before it, a
   redelivered copy could bring back the media descriptor of a message whose
   content retention had erased, with no expiry. The migration cannot tell
   such a row apart from one written under "keep forever" (`retention_days =
   -1`) with certainty, so it does not touch them. For organizations whose
   retention is not -1, a row with media but no expiry and no body can only
   come from that bug — this clears them (an org that switched from -1 to a
   finite retention keeps older rows with no expiry legitimately; exclude it):

```sql
-- Rows the old purge erased (body gone, expiry cleared) whose media
-- descriptor a redelivered copy brought back. Review the count first.
SELECT count(*) FROM messages m JOIN orgs o ON o.id = m.org_id
WHERE m.media_ref IS NOT NULL AND m.content_expires_at IS NULL
  AND m.body IS NULL AND m.direction = 'inbound' AND o.retention_days >= 0;

UPDATE messages m SET media_ref = NULL, media_file_name = NULL,
       content_purged_at = coalesce(m.content_purged_at, now())
FROM orgs o
WHERE o.id = m.org_id AND m.media_ref IS NOT NULL AND m.content_expires_at IS NULL
  AND m.body IS NULL AND m.direction = 'inbound' AND o.retention_days >= 0;
```

With multiple replicas, update one at a time. While one restarts, the lease on
its sessions expires in 15 s and another takes over — the window is the same one
as a failover.

Shutdown is orderly: `SIGTERM` stops accepting new connections, drains what is in
flight, releases the leases, and only then closes Postgres and Redis. Give the
orchestrator at least 30 s of `terminationGracePeriod`.

### Check where the image came from

```bash
gh attestation verify oci://ghcr.io/leoberchielli/awah:1.0.0 --owner leoberchielli
```

The attestation proves that image came out of that commit, through that workflow.
Anyone running a gateway with their own customers' credentials inside it has
reason enough to check this before deploying.

## Limits per tenant

One organization must not be able to use up what the others need. The send
slots, the webhook delivery slots and the integration turns follow the same
three rules:

- **A fixed ceiling per organization** — a share of the node's slots, the same
  whatever the order in which tenants arrive.
- **A reserve** — a share of the slots that only an organization with nothing
  in flight may take, one item at a time. A session with nothing in flight,
  in an organization already being served, may take a reserved slot too while
  more than half of the reserve is free — a new company (session) of a
  single-tenant installation goes out on the next cycle.
- **Turns** — the organization with the least in flight goes next, then the
  one served longest ago; a freed slot does not go back to whoever released
  it. Within an organization a fresh item goes before a retry, the session
  with the least in flight goes first, and one full session never hides the
  others.

For sends and webhooks, "in flight" is read from the database (`sending` /
`delivering` with a live claim) and the claim runs under an advisory lock, so
the ceilings hold across replicas; a claim that cannot get the lock within 2 s
skips the cycle instead of waiting behind a stalled transaction. A newcomer with one item is taken on the
next cycle while a reserved slot is free. The arithmetic limit: with the
defaults, about 14 cooperating organizations (4 filling their share of the
general slots, 10 taking one reserved slot each) can occupy a node's 50 send
slots; a newcomer then takes the first slot that frees — ahead of every
organization already served — so its wait is bounded by the deadline of the
items in flight (`MEDIA_FETCH_TIMEOUT_MS`, `WEBHOOK_TIMEOUT_MS`).

| Variable | Default | What it bounds |
| --- | --- | --- |
| `OUTBOX_MAX_CONCURRENT` | 50 | Send slots on the node |
| `OUTBOX_ORG_SHARE` | 0.2 | Share of those slots one organization may hold, across replicas (10 of 50) |
| `OUTBOX_RESERVE_SHARE` | 0.2 | Share kept for organizations with nothing in flight (10 of 50) |
| `OUTBOX_MAX_INFLIGHT_PER_SESSION` | 10 | Sends one session may have in flight, across replicas |
| `MEDIA_FETCH_TIMEOUT_MS` | 15000 | Downloading a `media.url` at send time; it holds a send slot, so it is short |
| `WEBHOOK_BATCH_SIZE` | 20 | Webhook delivery slots on the node |
| `WEBHOOK_ORG_SHARE` / `WEBHOOK_RESERVE_SHARE` | 0.2 / 0.2 | The same rules for webhook deliveries (4 of 20 each). A single-tenant installation can set `WEBHOOK_ORG_SHARE=1` |
| `WEBHOOK_MAX_PER_ORG` | 25 | Webhook subscriptions per organization |
| `INTEGRATION_MAX_INFLIGHT` | 32 | Calls to the integrations (Chatwoot, Typebot, HTTP) at once on the node |
| `INTEGRATION_MAX_INFLIGHT_PER_ORG` | 8 | The same, per organization |
| `INTEGRATION_RESERVE_SHARE` | 0.2 | Share of the integration turns kept for organizations with nothing in flight |
| `INTEGRATION_QUEUE_MAX` / `INTEGRATION_QUEUE_MAX_PER_ORG` | 1000 / 100 | Calls waiting for a turn. With the queue full, an organization below its fair part still gets in and the newest call of the organization holding the most is dropped; a dropped forward is logged (`integrations busy`) — the message itself is still stored and announced |
| `INTEGRATION_TIMEOUT_MS` | 10000 | Deadline of each call to an integration; caps the HTTP connector's own `timeoutMs`. A retry waits for its backoff without a turn |

## What to monitor

Alerts worth having, in order of urgency:

| Signal | Where | Why it matters |
| --- | --- | --- |
| Session with `desired_state=running` that is not running | dashboard, Operations tab | The queue keeps accepting and nothing goes out. It costs money in silence. |
| `awah_outbox_depth` growing without stopping | `/metrics` | Either the session dropped, or risk is holding messages, or throughput cannot keep up. |
| `awah_outbox_depth{status="dead"}` > 0 | `/metrics` | A message that exhausted its retries. It does not disappear on its own. |
| Risk score above 70 | `GET /v1/sessions/:id/risk` | The session is behaving the way sessions usually behave right before a ban. |
| Drops per hour rising on a session | dashboard, MTBF | A repeated `440` is a credential open in two places. |
| Webhooks in the dead queue | `GET /v1/webhooks/deliveries?status=dead` | Your endpoint is rejecting them or is down. |

The dashboard answers the first three at a glance. Prometheus is for what needs
to wake someone up.

## Retention and LGPD

`retentionDays` on the organization controls how long the **body** of the messages
is kept. Default 30 days.

- `0` never persists content — metadata only. This is the setting for anyone who
  does not want the customer's conversation in their database.
- `-1` keeps it forever. Know what you are doing.

Once the period expires, the row degrades to metadata: the volume and latency
KPIs keep working, the text disappears. The sweep runs every
`RETENTION_SWEEP_MS` (default 10 min).

WhatsApp message content is personal data. If you operate in Brazil, the period
you configure here is part of what has to be in your record of processing
activities.

## Choosing the engine in production

For serious commercial load, `cloud_api`. It is official, it carries no risk of a
ban, and it costs per conversation.

`baileys` is the choice for whoever accepts the risk in exchange for zero cost —
and, if that is the case, use a dedicated number. Never your personal one, never
the company's critical number. The risk engine lowers the probability of a ban;
it guarantees nothing, and no configuration of it makes the unofficial engine
compatible with the platform's terms of use.

Migrating from one to the other is one line, because both sit behind the same
`EngineAdapter`. What changes is in `GET /v1/engines`.
