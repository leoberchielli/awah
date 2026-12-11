import { lookup } from 'node:dns/promises'
import http from 'node:http'
import https from 'node:https'
import { isIP } from 'node:net'
import { type Readable, Transform } from 'node:stream'
import { badRequest } from './errors'

/**
 * Where the gateway is allowed to send a request someone else chose.
 *
 * Five features here take a URL from a user and make the server fetch it:
 * webhook subscriptions, the Chatwoot and Typebot base URLs, the HTTP
 * connector — including its test button, which returns the response body on
 * screen — and `media.url` in a send. Without this check that button is a proxy into whatever the server
 * can reach and nothing else can: the metrics port on loopback, the router's
 * admin page, a cloud provider's metadata endpoint at 169.254.169.254, an
 * internal API that trusts anything coming from inside.
 *
 * That is not a hypothetical. On the public demo, where every visitor signs in
 * as owner, `POST /v1/integrations/http/test` returned the body of the LAN
 * router's home page and of a metrics endpoint on 127.0.0.1. The feature was
 * doing exactly what it was written to do.
 *
 * The rule is narrow on purpose: only http and https, no credentials in the
 * URL, and every address the name resolves to has to be a public one.
 */

/** Ranges that are not the public internet, in CIDR-ish form. */
function isPrivateV4(ip: string): boolean {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true
  }
  const [a = 0, b = 0, c = 0] = parts

  if (a === 0) return true // "this network"
  if (a === 10) return true
  if (a === 127) return true // loopback
  if (a === 100 && b >= 64 && b <= 127) return true // carrier-grade NAT
  if (a === 169 && b === 254) return true // link-local, and cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 0 && c === 0) return true // IETF protocol assignments
  if (a === 192 && b === 0 && c === 2) return true // documentation
  if (a === 192 && b === 168) return true
  if (a === 198 && (b === 18 || b === 19)) return true // benchmarking
  if (a === 198 && b === 51 && c === 100) return true // documentation
  if (a === 203 && b === 0 && c === 113) return true // documentation
  if (a >= 224) return true // multicast, reserved, broadcast

  return false
}

/**
 * The eight 16-bit groups of an IPv6 address, whatever its spelling.
 *
 * Matching IPv6 as text is how the first version of this guard missed
 * `[::ffff:127.0.0.1]`: the WHATWG parser behind `new URL()` rewrites it as
 * `::ffff:7f00:1`, and the regex only knew the dotted form. Reading the bytes
 * makes every spelling — dotted, hex, zero-padded, `0:0:0:0:0:ffff:…` — the
 * same address. Only called after `isIP()` said 6, so the input is valid.
 */
function ipv6Groups(ip: string): number[] {
  let address = ip.toLowerCase().split('%')[0] ?? ''

  // An embedded dotted IPv4 tail becomes the last two groups.
  const dotted = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(address)
  if (dotted?.[1] && dotted[2]) {
    const [a = 0, b = 0, c = 0, d = 0] = dotted[2].split('.').map(Number)
    address = `${dotted[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`
  }

  const [head = '', tail] = address.split('::')
  const parse = (part: string) => (part ? part.split(':').map((g) => Number.parseInt(g, 16)) : [])
  const left = parse(head)
  const right = tail === undefined ? [] : parse(tail)
  const zeros = new Array(Math.max(0, 8 - left.length - right.length)).fill(0)
  return [...left, ...zeros, ...right]
}

function v4From(high: number, low: number): string {
  return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`
}

function isPrivateV6(ip: string): boolean {
  const g = ipv6Groups(ip)
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = g

  // IPv4-mapped (::ffff:0:0/96): IPv4 wearing an IPv6 hat, judged as IPv4.
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return isPrivateV4(v4From(g6, g7))
  }

  /*
   * Only 2000::/3 is global unicast. Everything outside it is refused as a
   * block: ::, ::1, the IPv4-compatible ::/96, SIIT ::ffff:0:0:0/96, NAT64
   * 64:ff9b::/96 and 64:ff9b:1::/48 (ways back to IPv4), the discard prefix,
   * unique local fc00::/7, link-local fe80::/10, site-local and multicast.
   */
  if ((g0 & 0xe000) !== 0x2000) return true

  // 6to4 carries an IPv4 address in the next 32 bits.
  if (g0 === 0x2002) return isPrivateV4(v4From(g1, g2))
  // Teredo hides an (obfuscated) IPv4 too; nothing legitimate needs it here.
  if (g0 === 0x2001 && g1 === 0) return true
  // Documentation.
  if (g0 === 0x2001 && g1 === 0x0db8) return true

  return false
}

/** True when the address belongs to the machine, the LAN or a reserved range. */
export function isPrivateAddress(ip: string): boolean {
  const family = isIP(ip)
  if (family === 4) return isPrivateV4(ip)
  if (family === 6) return isPrivateV6(ip)
  // Not an address at all: refuse rather than guess.
  return true
}

/**
 * One private destination an operator named on purpose: an exact host and an
 * exact port, nothing wider. `PRIVATE_TARGET_ALLOWLIST=app:3000,n8n:5678`.
 */
export interface AllowEntry {
  host: string
  port: number
}

/** Parses `host:port,[fd00::1]:8080`. Throws on anything that is not exact. */
export function parseAllowlist(raw: string | undefined): AllowEntry[] {
  if (!raw?.trim()) return []
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => {
      const match = /^(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9.-]+):(\d{1,5})$/.exec(item)
      const port = Number(match?.[2])
      if (!match?.[1] || !Number.isInteger(port) || port < 1 || port > 65_535) {
        throw new Error(
          `PRIVATE_TARGET_ALLOWLIST: "${item}" is not host:port. No wildcards, no CIDR, the port is required.`,
        )
      }
      return { host: match[1].replace(/^\[|\]$/g, '').toLowerCase(), port }
    })
}

/** Where the server may send a request someone else chose. */
export interface TargetPolicy {
  /** Exact host:port pairs that may resolve to private addresses. */
  allowlist?: readonly AllowEntry[]
  /**
   * Every private address allowed. Development only: in production the boot
   * refuses `ALLOW_PRIVATE_INTEGRATION_TARGETS=true` and the allowlist is the
   * only way to an internal destination.
   */
  allowPrivate?: boolean
  /** Injected in tests. Defaults to the system resolver. */
  resolve?: (hostname: string) => Promise<string[]>
}

/** The policy for webhooks and integrations, from the environment. */
export function targetPolicy(env: {
  NODE_ENV: string
  ALLOW_PRIVATE_INTEGRATION_TARGETS: boolean
  PRIVATE_TARGET_ALLOWLIST: readonly AllowEntry[]
}): TargetPolicy {
  return {
    allowlist: env.PRIVATE_TARGET_ALLOWLIST,
    allowPrivate: env.NODE_ENV !== 'production' && env.ALLOW_PRIVATE_INTEGRATION_TARGETS,
  }
}

export interface TargetCheckOptions extends TargetPolicy {
  /** Field name, so the error says which URL was refused. */
  field?: string
}

async function defaultResolve(hostname: string): Promise<string[]> {
  const addresses = await lookup(hostname, { all: true, verbatim: true })
  return addresses.map((entry) => entry.address)
}

function portOf(url: URL): number {
  return url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80
}

function allowlisted(url: URL, allowlist: readonly AllowEntry[] | undefined): boolean {
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  const port = portOf(url)
  return Boolean(allowlist?.some((entry) => entry.host === host && entry.port === port))
}

/** A URL that passed the check, with the addresses it may be reached at. */
export interface CheckedTarget {
  url: URL
  addresses: string[]
}

/**
 * Resolves and judges a URL the server is about to fetch.
 *
 * Only http and https, no credentials in the address, and every address the
 * name resolves to has to be public — unless this exact host and port are in
 * `PRIVATE_TARGET_ALLOWLIST`. The addresses come back so the connection can be
 * pinned to them (`safeFetch`): checking a name and then letting the socket
 * resolve it again is the gap DNS rebinding goes through.
 *
 * Refusals never carry the address a name resolved to: whoever reads the error
 * (a viewer looking at `lastError`) would otherwise get an internal DNS map.
 */
export async function checkTarget(
  raw: string,
  options: TargetCheckOptions = {},
): Promise<CheckedTarget> {
  const field = options.field ?? 'url'

  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw badRequest(`The ${field} is not a valid URL.`)
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw badRequest(
      `The ${field} has to be http or https — "${url.protocol.replace(':', '')}" is not something this gateway sends to.`,
    )
  }

  /*
   * `http://user:pass@host` is refused because the credentials would be sent
   * by the server, from the server, to a destination the caller chose — and
   * would sit in the database in plain text afterwards.
   */
  if (url.username || url.password) {
    throw badRequest(`The ${field} must not carry credentials in the address.`)
  }

  const hostname = url.hostname.replace(/^\[|\]$/g, '')
  let addresses: string[]
  if (isIP(hostname)) {
    addresses = [hostname]
  } else {
    try {
      addresses = await (options.resolve ?? defaultResolve)(hostname)
    } catch {
      throw badRequest(
        `The ${field} points at "${hostname}", which does not resolve from this server.`,
      )
    }
  }
  if (addresses.length === 0 || addresses.some((a) => !isIP(a))) throw refusal(field, hostname)

  const privateOk = options.allowPrivate || allowlisted(url, options.allowlist)
  // Every answer has to be acceptable: one private address in the set is enough.
  if (!privateOk && addresses.some((address) => isPrivateAddress(address))) {
    throw refusal(field, hostname)
  }

  return { url, addresses }
}

/**
 * `checkTarget` for callers that only need the verdict — saving a webhook or
 * an integration, provisioning at boot.
 *
 * A destination the operator allowed by name is accepted without resolving it
 * now: at boot, the container it names may not be up yet. Nothing is lost,
 * because every request still goes through `safeFetch`, which resolves, judges
 * and pins at the moment of use.
 */
export async function assertPublicTarget(
  raw: string,
  options: TargetCheckOptions = {},
): Promise<URL> {
  let url: URL | null = null
  try {
    url = new URL(raw)
  } catch {
    // checkTarget below gives the error.
  }
  if (
    url &&
    (url.protocol === 'http:' || url.protocol === 'https:') &&
    !url.username &&
    !url.password &&
    (options.allowPrivate || allowlisted(url, options.allowlist))
  ) {
    return url
  }
  return (await checkTarget(raw, options)).url
}

function refusal(field: string, target: string) {
  return badRequest(
    [
      `The ${field} points at ${target}, which resolves inside this server's own network.`,
      'The gateway refuses it: a URL someone else chooses must not be a way to reach',
      'services that are not on the internet. If the destination really is internal —',
      'a Chatwoot on the same Docker network, for instance — list its exact host and',
      'port in PRIVATE_TARGET_ALLOWLIST (e.g. chatwoot:3000).',
    ].join(' '),
  )
}

/** What a connector takes: the policy plus, in tests, a fake network. */
export interface OutboundOptions extends TargetPolicy {
  fetch?: typeof fetch
}

export interface SafeFetchOptions extends TargetCheckOptions {
  /** Injected in tests: replaces the pinned connection with a fake network. */
  fetchImpl?: typeof fetch
  /**
   * Redirect hops followed, each one checked like the first address.
   * Zero refuses any redirect.
   */
  maxRedirects?: number
  /** Whole-request deadline, redirects and body included. Defaults to 60 s. */
  timeoutMs?: number
  /** Ceiling on the response body; the transfer stops when it is crossed. */
  maxBytes?: number
}

const REDIRECTS = new Set([301, 302, 303, 307, 308])
/**
 * A response dropped without reading its body gives its socket back when it
 * is collected, as `fetch` does; until then the deadline closes it.
 */
const abandoned = new FinalizationRegistry<Readable>((source) => source.destroy())
/** Backstop for callers without their own deadline; it covers reading the body too. */
const DEFAULT_DEADLINE_MS = 60_000

/** What survives a hop to another origin: nothing that authenticates. */
const CROSS_ORIGIN_HEADERS = new Set(['accept', 'content-type', 'user-agent'])

const NULL_BODY = new Set([101, 204, 205, 304])

/** `::ffff:10.0.0.1` and `10.0.0.1` are the same peer. */
function samePeer(a: string | undefined, b: string): boolean {
  const strip = (ip: string) => ip.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, '').toLowerCase()
  return a !== undefined && strip(a) === strip(b)
}

/** Raised before any byte of the request left: the next judged address may be tried. */
class ConnectFailure extends Error {
  constructor(override readonly cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause))
    this.name = 'ConnectFailure'
  }
}

/**
 * One request on a fresh socket to one address that was already judged.
 *
 * The socket is opened to the IP itself — no name to resolve, so no resolver
 * a second time, and no custom `lookup` (which, answering synchronously, let a
 * synchronous connect error such as ENETUNREACH escape as an uncaught 'error'
 * and kill the process). The hostname still goes in `Host` and, for TLS, in
 * SNI and in the certificate check. `agent: false` means a socket of its own:
 * the global agent pools by host:port, and handed a request whose name now
 * judged public a socket still connected to the old, private address. And the
 * peer is checked once connected: if it is not the judged address, nothing is
 * sent.
 */
function pinnedRequest(
  url: URL,
  init: { method: string; headers: Headers; body?: string | Buffer; signal: AbortSignal },
  address: string,
  maxBytes: number | undefined,
): Promise<Response> {
  const transport = url.protocol === 'https:' ? https : http
  const hostname = url.hostname.replace(/^\[|\]$/g, '')
  const headers = Object.fromEntries(init.headers)
  headers.host = url.host

  return new Promise<Response>((resolve, reject) => {
    let connected = false
    /*
     * The resolving functions are let go as soon as the promise settles. The
     * request's listeners outlive it (they live as long as the socket), and
     * through a resolving function they would hold the promise — and with it
     * the Response — so an abandoned answer could never be collected and give
     * its socket back.
     */
    let pending: { resolve: (answer: Response) => void; reject: (error: unknown) => void } | null =
      { resolve, reject }
    const answerWith = (answer: Response) => {
      const settle = pending
      pending = null
      settle?.resolve(answer)
    }
    /*
     * Every way this can end goes through here, and every one of them leaves
     * the socket destroyed: whatever the other side answers — a status no
     * Response accepts, an upgrade, silence — is the other side's problem,
     * never an exception in this process or a promise left hanging.
     */
    const fail = (error: unknown) => {
      const settle = pending
      pending = null
      settle?.reject(connected ? error : new ConnectFailure(error))
      request.destroy()
    }

    const request = transport.request(
      {
        protocol: url.protocol,
        host: address,
        family: isIP(address),
        port: portOf(url),
        path: `${url.pathname}${url.search}`,
        method: init.method,
        headers,
        agent: false,
        ...(url.protocol === 'https:' && !isIP(hostname) ? { servername: hostname } : {}),
      },
      (response) => {
        try {
          const status = response.statusCode ?? 0
          // `new Response` throws outside 200-599, and 1xx is never a final answer.
          if (!Number.isInteger(status) || status < 200 || status > 599) {
            response.destroy()
            fail(new Error(`The destination answered with an invalid HTTP status (${status}).`))
            return
          }
          const responseHeaders = new Headers()
          for (const [name, value] of Object.entries(response.headers)) {
            if (Array.isArray(value)) for (const v of value) responseHeaders.append(name, v)
            else if (value !== undefined) responseHeaders.set(name, value)
          }

          if (NULL_BODY.has(status) || init.method === 'HEAD') {
            response.resume()
            answerWith(new Response(null, { status, headers: responseHeaders }))
            return
          }

          const capped = cappedBody(maxBytes, () => response.destroy())
          response.on('error', (error) => capped.destroy(error))
          response.on('aborted', () => capped.destroy(new Error('The response was cut short.')))
          response.pipe(capped)
          const body = toWebStream(capped, response)
          const answer = new Response(body, { status, headers: responseHeaders })
          abandoned.register(answer, response)
          answerWith(answer)
        } catch (error) {
          response.destroy()
          fail(error)
        }
      },
    )

    // A 101 Upgrade never becomes a 'response': without this it hung forever.
    request.on('upgrade', (_response, socket) => {
      socket.destroy()
      fail(new Error('The destination tried to switch protocols, which the gateway does not do.'))
    })
    request.on('socket', (socket) => {
      socket.once('connect', () => {
        connected = true
        if (!samePeer(socket.remoteAddress, address)) {
          fail(new Error('The connection did not reach the address that was checked.'))
        }
      })
    })
    request.on('error', fail)
    // Closed with no answer at all: an error, not a promise that never settles.
    request.on('close', () => fail(new Error('The connection closed without an answer.')))

    /*
     * The deadline covers everything — connecting, waiting, and reading the
     * body. Aborting destroys the socket even after the answer arrived, which
     * errors the body stream instead of leaving it open.
     */
    const onAbort = () => {
      const reason = init.signal.reason ?? new Error('The request was aborted.')
      fail(reason)
      request.destroy(reason instanceof Error ? reason : undefined)
    }
    if (init.signal.aborted) {
      onAbort()
      return
    }
    // Kept until the signal itself goes away: the body may still be streaming.
    init.signal.addEventListener('abort', onAbort, { once: true })

    if (init.body !== undefined) request.write(init.body)
    request.end()
  })
}

/** Ceiling on an integration's answer (HTTP connector, Chatwoot, Typebot). */
export const MAX_ANSWER_BYTES = 1024 * 1024

/** Size of the blocks the body is handed on in. */
const BODY_BLOCK = 64 * 1024

/**
 * The body, counted by bytes and handed on in blocks.
 *
 * A chunked answer of one-byte chunks used to travel as one object per byte —
 * Buffer, Uint8Array, stream entry, reader entry — about a hundred times its
 * size in memory, and ten of them at once took the process past its heap.
 * Here every piece is copied into a 64 KiB block and only whole blocks go on,
 * and a body split into absurdly many pieces is refused outright: the parser's
 * work per piece is the one cost the copy cannot remove.
 */
function cappedBody(maxBytes: number | undefined, stopSource: () => void): Transform {
  const maxPieces =
    maxBytes === undefined ? Number.POSITIVE_INFINITY : 4096 + Math.floor(maxBytes / 256)
  let total = 0
  let pieces = 0
  let block: Buffer | null = null
  let filled = 0
  // Destroyed here and now: an error through the callback lands a tick later,
  // after the source's own 'aborted', and the reason would read "cut short".
  const refuse = (stream: Transform, message: string) => {
    block = null
    stream.destroy(new Error(message))
    stopSource()
  }
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      total += chunk.length
      pieces += 1
      if (maxBytes !== undefined && total > maxBytes) {
        refuse(this, `The response is larger than the ${maxBytes}-byte limit.`)
        return
      }
      if (pieces > maxPieces) {
        refuse(this, 'The response arrived in too many pieces.')
        return
      }
      let offset = 0
      while (offset < chunk.length) {
        if (!block) {
          block = Buffer.allocUnsafe(BODY_BLOCK)
          filled = 0
        }
        const copied = chunk.copy(block, filled, offset)
        filled += copied
        offset += copied
        if (filled === BODY_BLOCK) {
          this.push(block)
          block = null
        }
      }
      done()
    },
    flush(done) {
      if (block && filled > 0) this.push(block.subarray(0, filled))
      block = null
      done()
    },
  })
}

/**
 * Reads a whole body, at most `maxBytes`, into one buffer.
 *
 * The only way a caller reads an answer it keeps: `text()` and
 * `arrayBuffer()` know no ceiling and keep every piece as it came. The buffer
 * grows by doubling, so the memory is the body and not the number of pieces;
 * the ceiling is checked on bytes, Content-Length is not trusted, and an error
 * on the way — the ceiling, a reset, the deadline — is an error, never a
 * shorter body.
 */
export async function readBodyCapped(response: Response, maxBytes: number): Promise<Buffer> {
  const tooLarge = () => new Error(`The response is larger than the ${maxBytes}-byte limit.`)
  const declared = Number(response.headers.get('content-length'))
  if (response.headers.has('content-length') && Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined)
    throw tooLarge()
  }
  if (!response.body) return Buffer.alloc(0)

  const reader = response.body.getReader()
  let buffer = Buffer.allocUnsafe(Math.min(maxBytes, BODY_BLOCK))
  let length = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (length + value.byteLength > maxBytes) throw tooLarge()
      if (length + value.byteLength > buffer.length) {
        const grown = Buffer.allocUnsafe(
          Math.min(maxBytes, Math.max(buffer.length * 2, length + value.byteLength)),
        )
        buffer.copy(grown, 0, 0, length)
        buffer = grown
      }
      buffer.set(value, length)
      length += value.byteLength
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined)
    throw error
  }
  return buffer.subarray(0, length)
}

/**
 * A web stream over the response body that survives being cancelled.
 *
 * `Readable.toWeb` kept pushing chunks that were already in flight after the
 * consumer cancelled (a redirect hop, a webhook answer that is discarded), and
 * the enqueue on a closed controller was an uncaught exception — a crash of
 * the whole process. Here cancelling destroys the source, and every push after
 * that is dropped.
 */
function toWebStream(source: Readable, socketSide: Readable): ReadableStream<Uint8Array> {
  let done = false
  return new ReadableStream<Uint8Array>({
    start(controller) {
      source.on('data', (chunk: Buffer) => {
        if (done) return
        controller.enqueue(new Uint8Array(chunk))
        if ((controller.desiredSize ?? 1) <= 0) source.pause()
      })
      source.on('end', () => {
        if (done) return
        done = true
        controller.close()
      })
      source.on('error', (error) => {
        if (done) return
        done = true
        controller.error(error)
      })
    },
    pull() {
      source.resume()
    },
    cancel() {
      done = true
      source.destroy()
      socketSide.destroy()
    },
  })
}

/** Tries the judged addresses in order, moving on only while nothing was sent. */
async function pinnedFetch(
  url: URL,
  init: { method: string; headers: Headers; body?: string | Buffer; signal: AbortSignal },
  addresses: string[],
  maxBytes: number | undefined,
): Promise<Response> {
  let last: unknown = new Error('no address to connect to')
  for (const address of addresses) {
    try {
      return await pinnedRequest(url, init, address, maxBytes)
    } catch (error) {
      if (!(error instanceof ConnectFailure) || init.signal.aborted) {
        throw error instanceof ConnectFailure ? error.cause : error
      }
      last = error.cause
    }
  }
  throw last
}

/**
 * The only way this server fetches a URL someone else chose.
 *
 * Webhooks, the three integrations, `media.url` and the bootstrap webhook all
 * go through here, at the moment of use — not only when the URL was saved,
 * since a name that resolved to a public address then can resolve to
 * 127.0.0.1 now. Each hop is resolved once, judged (`checkTarget`) and
 * connected to the judged address only. Redirects are followed by hand, at
 * most `maxRedirects`, each new address judged like the first; a hop to
 * another origin drops every header that is not plainly harmless (`fetch`
 * itself only strips `authorization`, and Chatwoot's token travels as
 * `api_access_token`).
 */
export async function safeFetch(
  raw: string | URL,
  init: RequestInit = {},
  options: SafeFetchOptions = {},
): Promise<Response> {
  const maxRedirects = options.maxRedirects ?? 3
  // Always a deadline, even when the caller forgot one: a destination that never answers ends here.
  const signals = [init.signal, AbortSignal.timeout(options.timeoutMs ?? DEFAULT_DEADLINE_MS)]
  const signal = AbortSignal.any(signals.filter((s): s is AbortSignal => Boolean(s)))

  let target = await checkTarget(String(raw), options)
  let method = (init.method ?? 'GET').toUpperCase()
  let body = init.body as string | Buffer | undefined
  let headers = new Headers(init.headers)

  for (let hop = 0; ; hop++) {
    const response = options.fetchImpl
      ? await options.fetchImpl(target.url, {
          ...init,
          method,
          body,
          headers: hop === 0 ? init.headers : headers,
          signal,
          redirect: 'manual',
        })
      : await pinnedFetch(
          target.url,
          { method, headers, body, signal },
          target.addresses,
          options.maxBytes,
        ).catch((error: unknown) => {
          throw connectionFailure(options.field ?? 'url', target.url.hostname, error)
        })

    const location = response.headers.get('location')
    if (!REDIRECTS.has(response.status) || !location) return response

    await response.body?.cancel().catch(() => undefined)
    if (hop >= maxRedirects) {
      throw badRequest(
        maxRedirects === 0
          ? `The ${options.field ?? 'url'} answered with a redirect (HTTP ${response.status}), which the gateway does not follow.`
          : `The ${options.field ?? 'url'} redirected more than ${maxRedirects} times.`,
      )
    }

    const next = await checkTarget(new URL(location, target.url).toString(), options)

    if (next.url.origin !== target.url.origin) {
      const kept = new Headers()
      for (const [name, value] of headers) {
        if (CROSS_ORIGIN_HEADERS.has(name)) kept.set(name, value)
      }
      headers = kept
    }

    // The fetch standard's rule: 303, and 301/302 after a POST, become a GET.
    if (response.status === 303 || (method === 'POST' && response.status < 303)) {
      method = 'GET'
      body = undefined
      headers.delete('content-type')
    }

    target = next
  }
}

/**
 * A failed connection, without the address: Node's own message ("connect
 * ECONNREFUSED 10.0.0.7:3000") would put the resolved IP into lastError,
 * which viewers read. The code says enough to act on.
 */
function connectionFailure(field: string, host: string, error: unknown): Error {
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
    return error
  }
  const code = (error as { code?: unknown })?.code
  return new Error(
    `Could not reach the ${field} at ${host}${typeof code === 'string' ? ` (${code})` : ''}.`,
  )
}
