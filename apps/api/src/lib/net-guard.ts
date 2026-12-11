import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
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

export interface TargetCheckOptions {
  /**
   * Lets private addresses through.
   *
   * There is a legitimate case for it — a Chatwoot on the same Docker network,
   * an n8n on the LAN — and it is why this is a setting and not a hard rule.
   * It is off by default because the damage when it is wrong is silent, and
   * whoever needs it knows they need it.
   */
  allowPrivate?: boolean
  /** Field name, so the error says which URL was refused. */
  field?: string
  /** The setting that opts back in, named in the refusal. */
  optInSetting?: string
  /** Injected in tests. Defaults to the system resolver. */
  resolve?: (hostname: string) => Promise<string[]>
}

async function defaultResolve(hostname: string): Promise<string[]> {
  const addresses = await lookup(hostname, { all: true, verbatim: true })
  return addresses.map((entry) => entry.address)
}

/**
 * Refuses a URL the server should not be asked to fetch.
 *
 * Resolving the name here still leaves a gap: DNS can answer with a public
 * address now and a private one at connect time, moments later. Closing it
 * completely means pinning the connection to the address that was checked,
 * which the platform's `fetch` does not expose. What this does close is every
 * direct attempt — an IP literal, `localhost`, an internal name — which is what
 * the exposure actually looked like. The residual case is written down in
 * SECURITY.md rather than left for someone to discover.
 */
export async function assertPublicTarget(
  raw: string,
  options: TargetCheckOptions = {},
): Promise<URL> {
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

  if (options.allowPrivate) return url

  const hostname = url.hostname.replace(/^\[|\]$/g, '')

  if (isIP(hostname)) {
    if (isPrivateAddress(hostname)) throw refusal(field, hostname, options.optInSetting)
    return url
  }

  let addresses: string[]
  try {
    addresses = await (options.resolve ?? defaultResolve)(hostname)
  } catch {
    throw badRequest(
      `The ${field} points at "${hostname}", which does not resolve from this server.`,
    )
  }

  if (addresses.length === 0) throw refusal(field, hostname, options.optInSetting)

  // Every answer has to be public: one private address in the set is enough.
  const offender = addresses.find((address) => isPrivateAddress(address))
  if (offender) throw refusal(field, `${hostname} (${offender})`, options.optInSetting)

  return url
}

function refusal(field: string, target: string, setting = 'ALLOW_PRIVATE_INTEGRATION_TARGETS') {
  return badRequest(
    [
      `The ${field} points at ${target}, which is inside this server's own network.`,
      'The gateway refuses it: a URL someone else chooses must not be a way to reach',
      'services that are not on the internet. If the destination really is internal —',
      'a Chatwoot on the same Docker network, for instance — start the instance with',
      `${setting}=true.`,
    ].join(' '),
  )
}

/**
 * How a connector reaches the address it was configured with. Every request
 * goes through `guardedFetch`, so the destination is checked at each use and on
 * every redirect hop, not only when the integration was saved.
 */
export interface OutboundOptions {
  fetch?: typeof fetch
  /** `ALLOW_PRIVATE_INTEGRATION_TARGETS`. Off unless the instance opted in. */
  allowPrivate?: boolean
  /** Injected in tests. */
  resolve?: (hostname: string) => Promise<string[]>
}

export interface GuardedFetchOptions extends TargetCheckOptions {
  /** Injected in tests. Defaults to the platform's `fetch`. */
  fetchImpl?: typeof fetch
  /**
   * Redirect hops followed, each one checked like the first address.
   * Zero refuses any redirect.
   */
  maxRedirects?: number
}

const REDIRECTS = new Set([301, 302, 303, 307, 308])

/** What survives a hop to another origin: nothing that authenticates. */
const CROSS_ORIGIN_HEADERS = new Set(['accept', 'content-type', 'user-agent'])

/**
 * `fetch` for a URL someone else chose.
 *
 * The check in `assertPublicTarget` only covers the address it is given. Left
 * to itself, `fetch` follows a `302 Location: http://169.254.169.254/` without
 * asking anyone — so a public URL that redirects inward walks straight past the
 * guard, and the connector test button hands the internal page back. Here
 * redirects are followed by hand, and every hop is checked as if the caller
 * had typed it. A hop to another origin also drops every header that is not
 * plainly harmless: `fetch` itself only strips `authorization`, and Chatwoot's
 * token travels as `api_access_token`.
 *
 * Every outbound request to a caller-chosen URL goes through here, so the check
 * also runs at each use and not only when the URL was saved: a name that
 * resolved to a public address then may resolve to 127.0.0.1 now.
 */
export async function guardedFetch(
  raw: string | URL,
  init: RequestInit = {},
  options: GuardedFetchOptions = {},
): Promise<Response> {
  const doFetch = options.fetchImpl ?? fetch
  const maxRedirects = options.maxRedirects ?? 3

  let url = await assertPublicTarget(String(raw), options)
  let method = (init.method ?? 'GET').toUpperCase()
  let body = init.body
  let headers = init.headers

  for (let hop = 0; ; hop++) {
    const response = await doFetch(url, { ...init, method, body, headers, redirect: 'manual' })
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

    const next = await assertPublicTarget(new URL(location, url).toString(), options)

    if (next.origin !== url.origin) {
      const kept = new Headers()
      for (const [name, value] of new Headers(headers)) {
        if (CROSS_ORIGIN_HEADERS.has(name)) kept.set(name, value)
      }
      headers = kept
    }

    // The fetch standard's rule: 303, and 301/302 after a POST, become a GET.
    if (response.status === 303 || (method === 'POST' && response.status < 303)) {
      method = 'GET'
      body = undefined
      const withoutBody = new Headers(headers)
      withoutBody.delete('content-type')
      headers = withoutBody
    }

    url = next
  }
}
