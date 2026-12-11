# Security policy

*[Português](SECURITY.pt-BR.md)*

## Reporting a vulnerability

**Do not open a public issue.** Use
[GitHub's private vulnerability reporting](https://github.com/leoberchielli/awah/security/advisories/new)
— it notifies the maintainer directly and keeps the conversation closed until
there is a fix.

Include whatever you have: version, steps to reproduce, the impact you see. A
proof of concept helps a lot, but a report without one is welcome too.

Response within 72 hours. The project is maintained by one person part-time — if
the fix is going to take a while, you will hear why.

Credit in the changelog and in the advisory, unless you would rather stay
anonymous.

## Supported versions

The project has not had a stable release yet. Until v1.0, only `main` gets
security fixes.

## The threat model

What AWAH assumes and what it does not protect — reading this keeps you from
reporting a deliberate decision as a flaw.

### What is protected

- **Session credentials at rest.** The Baileys auth state and the Cloud API
  token live encrypted with AES-256-GCM in Postgres. Read access to the database
  reveals neither one.
- **API key secrets.** Stored only as SHA-256. The database does not let anyone
  reconstruct the key.
- **Passwords.** argon2id with the parameters OWASP recommends.
- **Isolation between organizations.** All data access goes through
  tenant-scoped repositories, which refuse to query without an `orgId`.
- **Key scope.** A key with `sessionScope` answers **404**, not 403, for sessions
  outside its scope — a 403 would confirm the session exists.
- **Separation between credentials.** An API key never administers identity: it
  does not create other keys, does not promote members, does not change the
  organization. When a key leaks, the damage should be "someone sent messages in
  my name", not account takeover.
- **Webhook replay.** The signature covers `timestamp.body`. A captured delivery
  cannot be resent after the window, and changing the timestamp invalidates the
  signature.
- **Forged Meta events.** The callback is the only public endpoint, and that is
  exactly why `appSecret` is required. The check is an HMAC over the raw bytes.
- **The server's own network.** Five features take a URL from a user and make
  the server fetch it: webhook subscriptions, the Chatwoot and Typebot base
  URLs, the HTTP connector — whose test button returns the response body on
  screen — and `media.url` in a send, whose bytes go back out over WhatsApp.
  Every one of them refuses a destination that resolves to loopback, a private
  range, link-local (including `169.254.169.254`, where cloud providers keep
  instance credentials), CGNAT, multicast or any IPv6 outside global unicast —
  and IPv4 written inside IPv6 (`[::ffff:127.0.0.1]`, `[::ffff:7f00:1]`, 6to4,
  NAT64) is judged by the IPv4 it carries. The check runs on every request, not
  only when the URL was saved, and on every redirect hop: redirects are followed
  by hand, each new address checked like the first, and a hop to another origin
  drops every credential header. `media.url` does not follow redirects at all.

  `ALLOW_PRIVATE_INTEGRATION_TARGETS=true` turns the restriction off for
  webhooks and integrations on an instance that genuinely talks to an internal
  Chatwoot or n8n. It does **not** open `media.url`: that one has its own
  switch, `MEDIA_URL_ALLOW_PRIVATE` (off by default), because any operator key
  can send media while only an administrator configures integrations. Do not
  set either on anything the public can reach.

### What is not protected

- **Write access to Postgres.** Whoever writes to the database controls the
  gateway. There is no defense against that, and there should not be — treat it
  as part of the trust surface.
- **Write access to Redis, partly.** What the replicas tell each other through
  Redis — session commands (stop, logout, pairing code, engine operations),
  their replies and the cached pairing QR — is sealed with an HMAC under
  `CLUSTER_SECRET` (or a key derived from `ENCRYPTION_KEY` with HKDF), bound to
  the session, the command id and a timestamp, refused when replayed, and a
  reply only counts when it comes from the node the lease names. So a Redis
  writer cannot run a command, forge an answer or put its own QR on the
  operator's screen. What stays in Redis unsealed is bookkeeping whose worst
  case is availability or pacing, not access: the session leases (deleting one
  makes the owner drop the session and another node take it), the rate-limit
  counters and the risk engine's send budget (resetting them lets more traffic
  through, raising the chance of a WhatsApp ban but granting no permission).
  Keep Redis on a private network with a password; do not expose it.
- **The encryption key.** `ENCRYPTION_KEY` sits in an environment variable.
  Whoever reads the process environment decrypts the sessions. If that is not
  acceptable in your scenario, the place to solve it is a KMS, and the project
  does not integrate one yet.
- **Getting blocked by WhatsApp.** The risk engine lowers the probability. It
  guarantees nothing, and no configuration of it makes the unofficial engine safe
  under the platform's terms of use.
- **Message content in transit to your webhook.** It is HTTPS up to your
  endpoint; past that it is on you.
- **Distributed denial of service.** There is rate limiting per key and per IP,
  and a body size cap. That holds off ordinary abuse, not a coordinated attack —
  for that, put a proxy or CDN in front.
- **DNS rebinding on an outbound URL.** The destination check resolves the name
  and refuses private answers, but the connection happens a moment later and can
  land somewhere else if the name is under an attacker's control and answers
  differently each time. Closing that means pinning the socket to the address
  that was checked, which the platform's `fetch` does not expose. On an instance
  where anyone can register a webhook — a public demo, say — the answer is a
  network policy underneath the process, not a check inside it: the demo runs
  with the private ranges denied at the kernel by systemd.

## Before exposing an instance

The minimum list. The process enforces the first three on its own; the rest it
does not.

1. **Generate your own secrets.** Under `NODE_ENV=production` the API refuses to
   start with this repository's development values — they are in
   `docker-compose.yml` and `.env.example`, and whoever reads them forges a
   session cookie and decrypts the sessions.

   ```bash
   openssl rand -base64 32   # ENCRYPTION_KEY
   openssl rand -base64 48   # COOKIE_SECRET
   ```

2. **Set `METRICS_TOKEN`.** Without it, `/metrics` hands message volume, session
   count and operational health to anyone who can reach the port. The API warns
   at boot when it is missing.

3. **Configure `TRUST_PROXY` for your topology.** The default is `false`.
   Turning it on with no proxy in front lets any client pick its own IP via
   `X-Forwarded-For` and slip past the rate limit. Behind a proxy, prefer the
   CIDR list over unrestricted trust.

4. **Use `NODE_ENV=production`.** That is what turns on the `secure` flag of the
   session cookie. Outside production the cookie travels without it.

5. **Terminate TLS before the API.** AWAH speaks HTTP; HTTPS is spoken by the
   proxy or the load balancer in front of it.

6. **Do not expose Postgres or Redis.** In this repository's
   `docker-compose.yml` both ports are published to make development easier. In
   production, take that out.

7. **Close registration.** `POST /v1/auth/register` already closes itself once an
   organization exists, but check that it does exist before opening the door.

8. **Leave `ALLOW_PRIVATE_INTEGRATION_TARGETS` and `MEDIA_URL_ALLOW_PRIVATE`
   off.** On by default they are not, and they should stay that way anywhere
   untrusted people can create a webhook, an integration or a send: the URL they
   choose is a request your server makes, from inside your network.

## Disclosure

Security fixes ship in their own release, with a published advisory. If the flaw
allows remote exploitation without authentication, the advisory comes before the
technical details.
