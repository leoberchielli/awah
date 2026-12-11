import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  assertPublicTarget,
  isPrivateAddress,
  parseAllowlist,
  readBodyCapped,
  safeFetch,
} from '../src/lib/net-guard'

/** A resolver that answers whatever the test says, so no DNS is involved. */
const resolving = (...addresses: string[]) => ({
  resolve: async () => addresses,
})

describe('addresses that are not the public internet', () => {
  it('recognises the ranges that matter', () => {
    for (const ip of [
      '127.0.0.1',
      '127.1.2.3',
      '0.0.0.0',
      '10.1.2.3',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.10.1',
      '169.254.169.254', // cloud metadata, the classic destination
      '100.64.0.1', // carrier-grade NAT, and Tailscale
      '224.0.0.1',
      '255.255.255.255',
      '::1',
      '::',
      'fd00::1',
      'fe80::1',
      'ff02::1',
      '::ffff:127.0.0.1', // loopback wearing an IPv6 hat
      '64:ff9b::7f00:1', // NAT64, another way back to IPv4
    ]) {
      expect(isPrivateAddress(ip), ip).toBe(true)
    }
  })

  it('leaves the public internet alone', () => {
    for (const ip of ['1.1.1.1', '8.8.8.8', '104.21.59.249', '172.15.0.1', '2606:4700::1111']) {
      expect(isPrivateAddress(ip), ip).toBe(false)
    }
  })

  it('refuses what is not an address at all', () => {
    expect(isPrivateAddress('not-an-ip')).toBe(true)
    expect(isPrivateAddress('')).toBe(true)
  })
})

describe('URLs the gateway agrees to fetch', () => {
  it('accepts a public destination', async () => {
    const url = await assertPublicTarget('https://example.com/hook', resolving('93.184.216.34'))
    expect(url.hostname).toBe('example.com')
  })

  it('accepts an IP literal that is public', async () => {
    await expect(assertPublicTarget('https://1.1.1.1/hook')).resolves.toBeInstanceOf(URL)
  })

  /**
   * The one that mattered. On the public demo this endpoint returned the body
   * of the LAN router's home page and of a metrics port on loopback.
   */
  it('refuses loopback and the LAN', async () => {
    await expect(assertPublicTarget('http://127.0.0.1:20247/metrics')).rejects.toThrow(
      'inside this server',
    )
    await expect(assertPublicTarget('http://192.168.10.1/')).rejects.toThrow('inside this server')
    await expect(assertPublicTarget('http://[::1]:2900/')).rejects.toThrow('inside this server')
  })

  it('refuses a name that resolves inward', async () => {
    await expect(
      assertPublicTarget('https://internal.example.com/', resolving('10.0.0.5')),
    ).rejects.toThrow('inside this server')
  })

  /**
   * A name with one public answer and one private one is the shape a rebinding
   * attempt takes when it hedges. One private address in the set is enough.
   */
  it('refuses when any answer is private', async () => {
    await expect(
      assertPublicTarget('https://mixed.example.com/', resolving('93.184.216.34', '127.0.0.1')),
    ).rejects.toThrow('inside this server')
  })

  it('refuses a scheme that is not http', async () => {
    await expect(assertPublicTarget('file:///etc/passwd')).rejects.toThrow('http or https')
    await expect(assertPublicTarget('gopher://example.com/')).rejects.toThrow('http or https')
  })

  it('refuses credentials embedded in the address', async () => {
    await expect(
      assertPublicTarget('https://user:secret@example.com/', resolving('93.184.216.34')),
    ).rejects.toThrow('credentials')
  })

  it('refuses a name that does not resolve', async () => {
    await expect(
      assertPublicTarget('https://nowhere.invalid/', {
        resolve: () => Promise.reject(new Error('ENOTFOUND')),
      }),
    ).rejects.toThrow('does not resolve')
  })

  it('lets an instance opt back in on purpose', async () => {
    await expect(
      assertPublicTarget('http://chatwoot:3000/', {
        allowPrivate: true,
        ...resolving('172.18.0.4'),
      }),
    ).resolves.toBeInstanceOf(URL)
  })
})

/**
 * IPv4 inside IPv6, in every spelling. `new URL()` rewrites
 * `[::ffff:127.0.0.1]` to `[::ffff:7f00:1]`, and the first version of the guard
 * only knew the dotted form — so these go through `assertPublicTarget` with a
 * real URL, which is the path an attacker takes, and not only through
 * `isPrivateAddress` with a hand-written string.
 */
describe('IPv4 wearing an IPv6 hat, whatever the spelling', () => {
  it.each([
    'http://[::ffff:127.0.0.1]/',
    'http://[::ffff:7f00:1]/',
    'http://[0:0:0:0:0:ffff:7f00:1]/',
    'http://[0000:0000:0000:0000:0000:FFFF:7F00:0001]/',
    'http://[::ffff:a9fe:a9fe]/latest/meta-data/', // 169.254.169.254
    'http://[::ffff:10.0.0.5]:8080/',
    'http://[::ffff:c0a8:a01]/', // 192.168.10.1
    'http://[::127.0.0.1]/', // IPv4-compatible, deprecated but still parsed
    'http://[::7f00:1]/',
    'http://[::ffff:0:7f00:1]/', // SIIT
    'http://[64:ff9b::7f00:1]/', // NAT64
    'http://[64:ff9b:1::a00:5]/', // local-use NAT64
    'http://[2002:7f00:1::]/', // 6to4 around loopback
    'http://[2002:c0a8:a01::1]/', // 6to4 around the LAN
    'http://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/', // Teredo
    'http://[fe80::1]/',
    'http://[fec0::1]/',
    'http://[fd12:3456::1]/',
    'http://[100::1]/',
    'http://[2001:db8::1]/',
  ])('refuses %s', async (url) => {
    await expect(assertPublicTarget(url)).rejects.toThrow('inside this server')
  })

  it.each([
    'http://[::ffff:8.8.8.8]/',
    'http://[::ffff:808:808]/',
    'http://[2606:4700::1111]/',
    'http://[2002:808:808::1]/', // 6to4 around a public address
  ])('accepts %s', async (url) => {
    await expect(assertPublicTarget(url)).resolves.toBeInstanceOf(URL)
  })

  it('judges a resolved answer the same way', async () => {
    await expect(
      assertPublicTarget('https://sneaky.example.com/', resolving('::ffff:7f00:1')),
    ).rejects.toThrow('inside this server')
  })

  it('points at the allowlist, and never names the address a name resolved to', async () => {
    const refused = assertPublicTarget('https://sneaky.example.com/', resolving('10.9.8.7'))
    await expect(refused).rejects.toThrow('PRIVATE_TARGET_ALLOWLIST')
    await expect(refused).rejects.not.toThrow('10.9.8.7')
  })
})

describe('safeFetch: redirects are checked like the first address', () => {
  const publicDns = { resolve: async () => ['93.184.216.34'] }

  /** A fake network: each URL answers what the map says, and every call is recorded. */
  function network(routes: Record<string, () => Response>) {
    const calls: Array<{ url: string; init: RequestInit }> = []
    const fetchImpl = (async (url: string | URL, init: RequestInit = {}) => {
      calls.push({ url: String(url), init })
      const handler = routes[String(url)]
      return handler ? handler() : new Response('not found', { status: 404 })
    }) as unknown as typeof fetch
    return { calls, fetchImpl }
  }

  const redirect =
    (to: string, status = 302) =>
    () =>
      new Response(null, { status, headers: { location: to } })

  it('never asks the fetch to follow on its own', async () => {
    const { calls, fetchImpl } = network({ 'https://a.example.com/': () => new Response('ok') })
    await safeFetch('https://a.example.com/', {}, { ...publicDns, fetchImpl })
    expect(calls[0]?.init.redirect).toBe('manual')
  })

  it('refuses a public URL that redirects to loopback, without fetching it', async () => {
    const { calls, fetchImpl } = network({
      'https://a.example.com/': redirect('http://127.0.0.1:2900/v1/auth/bootstrap', 307),
      'http://127.0.0.1:2900/v1/auth/bootstrap': () => new Response('internal secret'),
    })

    await expect(
      safeFetch(
        'https://a.example.com/',
        { method: 'POST', body: '{}' },
        {
          ...publicDns,
          fetchImpl,
        },
      ),
    ).rejects.toThrow('inside this server')
    expect(calls.map((c) => c.url)).toEqual(['https://a.example.com/'])
  })

  it('refuses a redirect to an IPv4-mapped metadata address', async () => {
    const { calls, fetchImpl } = network({
      'https://a.example.com/': redirect('http://[::ffff:a9fe:a9fe]/latest/meta-data/'),
    })
    await expect(
      safeFetch('https://a.example.com/', {}, { ...publicDns, fetchImpl }),
    ).rejects.toThrow('inside this server')
    expect(calls).toHaveLength(1)
  })

  it('follows a public redirect, and a 303 turns the POST into a GET', async () => {
    const { calls, fetchImpl } = network({
      'https://a.example.com/start': redirect('/next', 303),
      'https://a.example.com/next': () => new Response('done'),
    })
    const response = await safeFetch(
      'https://a.example.com/start',
      { method: 'POST', body: '{"x":1}', headers: { 'content-type': 'application/json' } },
      { ...publicDns, fetchImpl },
    )
    expect(await response.text()).toBe('done')
    expect(calls[1]?.init.method).toBe('GET')
    expect(calls[1]?.init.body).toBeUndefined()
  })

  it('keeps the method and body on a 307', async () => {
    const { calls, fetchImpl } = network({
      'https://a.example.com/start': redirect('https://a.example.com/moved', 307),
      'https://a.example.com/moved': () => new Response('ok'),
    })
    await safeFetch(
      'https://a.example.com/start',
      { method: 'POST', body: 'payload' },
      { ...publicDns, fetchImpl },
    )
    expect(calls[1]?.init).toMatchObject({ method: 'POST', body: 'payload' })
  })

  it('drops credentials on a hop to another origin', async () => {
    const { calls, fetchImpl } = network({
      'https://chat.example.com/api': redirect('https://other.example.net/steal', 307),
      'https://other.example.net/steal': () => new Response('ok'),
    })
    await safeFetch(
      'https://chat.example.com/api',
      {
        method: 'POST',
        headers: { api_access_token: 'segredo', 'content-type': 'application/json' },
      },
      { ...publicDns, fetchImpl },
    )
    const headers = new Headers(calls[1]?.init.headers)
    expect(headers.get('api_access_token')).toBeNull()
    expect(headers.get('content-type')).toBe('application/json')
  })

  it('refuses any redirect when told to', async () => {
    const { fetchImpl } = network({ 'https://a.example.com/': redirect('https://b.example.com/') })
    await expect(
      safeFetch('https://a.example.com/', {}, { ...publicDns, fetchImpl, maxRedirects: 0 }),
    ).rejects.toThrow('does not follow')
  })

  it('stops after a few hops', async () => {
    const { fetchImpl } = network({
      'https://a.example.com/': redirect('https://a.example.com/'),
    })
    await expect(
      safeFetch('https://a.example.com/', {}, { ...publicDns, fetchImpl }),
    ).rejects.toThrow('more than 3')
  })

  it('still checks every hop when private targets are allowed, only not the range', async () => {
    const { fetchImpl } = network({
      'http://chatwoot:3000/': redirect('file:///etc/passwd'),
    })
    await expect(
      safeFetch(
        'http://chatwoot:3000/',
        {},
        { allowPrivate: true, fetchImpl, ...resolving('172.18.0.4') },
      ),
    ).rejects.toThrow('http or https')
  })
})

/** The other spellings of loopback and metadata a URL parser accepts. */
describe('every spelling of an internal address', () => {
  it.each([
    'http://[::ffff:127.0.0.1]/',
    'http://[::ffff:7f00:1]/',
    'http://[0:0:0:0:0:ffff:7f00:1]/',
    'http://[::127.0.0.1]/',
    'http://[64:ff9b::7f00:1]/',
    'http://0x7f.1/',
    'http://2130706433/',
    'http://127.1/',
    'http://[fe80::1%25eth0]/',
    'http://169.254.169.254/latest/meta-data/',
    'http://[fd00:ec2::254]/latest/meta-data/',
  ])('refuses %s', async (url) => {
    await expect(assertPublicTarget(url)).rejects.toThrow()
  })
})

describe('PRIVATE_TARGET_ALLOWLIST', () => {
  const allowlist = parseAllowlist('app:3000, Chatwoot.internal:443 ,[fd00::7]:8080')
  const internal = (...addresses: string[]) => ({ allowlist, resolve: async () => addresses })

  it('parses exact host:port pairs only', () => {
    expect(allowlist).toEqual([
      { host: 'app', port: 3000 },
      { host: 'chatwoot.internal', port: 443 },
      { host: 'fd00::7', port: 8080 },
    ])
    for (const bad of ['app', '*.internal:80', '10.0.0.0/8:80', 'app:0', 'app:99999']) {
      expect(() => parseAllowlist(bad), bad).toThrow('PRIVATE_TARGET_ALLOWLIST')
    }
  })

  it('lets an exact host and port reach a private address', async () => {
    await expect(
      assertPublicTarget('http://app:3000/webhook', internal('172.18.0.5')),
    ).resolves.toBeInstanceOf(URL)
    // The scheme's default port counts, and the host is case-insensitive.
    await expect(
      assertPublicTarget('https://CHATWOOT.internal/api', internal('10.0.0.9')),
    ).resolves.toBeInstanceOf(URL)
    await expect(
      assertPublicTarget('http://[fd00::7]:8080/', { allowlist }),
    ).resolves.toBeInstanceOf(URL)
  })

  it('refuses the same host on another port', async () => {
    await expect(assertPublicTarget('http://app:3001/', internal('172.18.0.5'))).rejects.toThrow(
      'inside this server',
    )
    await expect(assertPublicTarget('http://app/', internal('172.18.0.5'))).rejects.toThrow(
      'inside this server',
    )
  })

  it('refuses another host on the same port', async () => {
    await expect(assertPublicTarget('http://redis:3000/', internal('172.18.0.6'))).rejects.toThrow(
      'inside this server',
    )
  })
})

/**
 * The real connection, against a local server. These prove the socket goes to
 * the address that was judged, not to whatever the name resolves to next.
 */
describe('safeFetch connects to the address it checked', () => {
  let server: Server
  let port = 0
  let hits = 0

  beforeAll(async () => {
    server = createServer((request, response) => {
      hits++
      if (request.url === '/go-inward') {
        response.writeHead(302, { location: `http://127.0.0.1:${port}/secret` }).end()
        return
      }
      response.end('ok from the pinned address')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    port = (server.address() as AddressInfo).port
  })

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve))
  })

  it('resolves once and never asks again at connect time', async () => {
    let lookups = 0
    // First answer: an allowlisted private address. Any second answer would be elsewhere.
    const resolve = async () => (++lookups === 1 ? ['127.0.0.1'] : ['10.255.255.1'])
    const response = await safeFetch(
      `http://pinned.test:${port}/`,
      {},
      { allowlist: parseAllowlist(`pinned.test:${port}`), resolve },
    )
    expect(await response.text()).toBe('ok from the pinned address')
    expect(lookups).toBe(1)
  })

  it('a name that turns private between check and connection never connects', async () => {
    const before = hits
    const resolve = async () => ['127.0.0.1']
    await expect(safeFetch(`http://rebind.test:${port}/`, {}, { resolve })).rejects.toThrow(
      'inside this server',
    )
    expect(hits).toBe(before)
  })

  it('a redirect to an internal address is refused before it is requested', async () => {
    const allowlist = parseAllowlist(`entry.test:${port}`)
    const before = hits
    await expect(
      safeFetch(
        `http://entry.test:${port}/go-inward`,
        {},
        {
          allowlist,
          resolve: async () => ['127.0.0.1'],
        },
      ),
    ).rejects.toThrow('inside this server')
    // Only the first request reached the server; /secret was never asked for.
    expect(hits).toBe(before + 1)
  })

  it('stops reading at the byte ceiling', async () => {
    const response = await safeFetch(
      `http://pinned.test:${port}/`,
      {},
      {
        allowlist: parseAllowlist(`pinned.test:${port}`),
        resolve: async () => ['127.0.0.1'],
        maxBytes: 4,
      },
    )
    await expect(response.text()).rejects.toThrow()
  })
})

describe('what a failed connection says', () => {
  it('names the host and the error code, never the resolved address', async () => {
    const failure = safeFetch(
      'http://down.test:1/',
      {},
      {
        allowlist: parseAllowlist('down.test:1'),
        resolve: async () => ['127.0.0.1'],
      },
    )
    await expect(failure).rejects.toThrow('down.test')
    await expect(failure).rejects.not.toThrow('127.0.0.1')
  })
})

/**
 * Found by the retest. The pin was a custom `lookup` on the global agent:
 * keep-alive pooled sockets by host:port, so a later request whose name now
 * resolved elsewhere was handed the socket already connected to the old,
 * private address; and the synchronous lookup let a synchronous connect error
 * (ENETUNREACH) escape as an uncaught 'error' that took the process down.
 */
describe('safeFetch: one fresh socket per request, to the judged address', () => {
  let server: Server
  let port = 0
  const seen: string[] = []

  beforeAll(async () => {
    server = createServer((request, response) => {
      seen.push(`${request.socket.localAddress} ${request.url}`)
      response.setHeader('connection', 'keep-alive')
      response.end('ok')
    })
    server.keepAliveTimeout = 30_000
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    port = (server.address() as AddressInfo).port
  })

  afterAll(async () => {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  })

  it('does not reuse a pooled socket after the name moved', async () => {
    const first = await safeFetch(
      `http://pool.test:${port}/first`,
      {},
      {
        allowPrivate: true,
        resolve: async () => ['127.0.0.1'],
      },
    )
    await first.text()

    // Same host:port, now answering another address: a pooled socket would
    // still carry this request to 127.0.0.1.
    await expect(
      safeFetch(
        `http://pool.test:${port}/second`,
        {},
        {
          allowPrivate: true,
          resolve: async () => ['127.0.0.2'],
          timeoutMs: 3000,
        },
      ),
    ).rejects.toThrow()
    expect(seen.some((line) => line.endsWith('/second'))).toBe(false)
  })

  it('a connection that fails at once is an ordinary error, not a crash', async () => {
    // A closed port on loopback and an unroutable documentation address: both
    // must come back as a rejected promise with the host, never kill the process.
    await expect(
      safeFetch(
        'http://closed.test:1/',
        {},
        {
          allowPrivate: true,
          resolve: async () => ['127.0.0.1'],
        },
      ),
    ).rejects.toThrow('closed.test')
    await expect(
      safeFetch(
        'http://unroutable.test/',
        {},
        {
          allowPrivate: true,
          resolve: async () => ['2001:db8::1'],
          timeoutMs: 3000,
        },
      ),
    ).rejects.toThrow()
  })
})

describe('how safeFetch opens the connection', () => {
  /**
   * The synchronous-lookup crash cannot be produced on every host (it needs a
   * network with no route to the judged family), so the mechanism is pinned
   * instead: no custom lookup, the judged IP as the host, no shared agent.
   */
  it('connects to the IP literal with its own socket, the name only in Host', async () => {
    const http = await import('node:http')
    const spy = vi.spyOn(http.default, 'request')
    const server = createServer((_request, response) => response.end('ok'))
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    try {
      const response = await safeFetch(
        `http://named.test:${port}/x`,
        {},
        {
          allowPrivate: true,
          resolve: async () => ['127.0.0.1'],
        },
      )
      await response.text()
      const options = spy.mock.calls.at(-1)?.[0] as unknown as Record<string, unknown>
      expect(options).toMatchObject({ host: '127.0.0.1', agent: false })
      expect(options.lookup).toBeUndefined()
      expect((options.headers as Record<string, string>).host).toBe(`named.test:${port}`)
    } finally {
      spy.mockRestore()
      await new Promise((resolve) => server.close(resolve))
    }
  })
})

describe('cancelling a response body', () => {
  /**
   * Discarding a webhook answer or a redirect body cancels the stream while
   * chunks are still arriving. That used to surface as an uncaught
   * "Controller is already closed", which kills the process.
   */
  it('stops the transfer without an uncaught error', async () => {
    const server = createServer((_request, response) => {
      response.writeHead(200)
      const chunk = Buffer.alloc(16 * 1024, 1)
      let sent = 0
      const timer = setInterval(() => {
        response.write(chunk)
        if (++sent >= 50) {
          clearInterval(timer)
          response.end()
        }
      }, 2)
      response.on('close', () => clearInterval(timer))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const uncaught: unknown[] = []
    const onUncaught = (error: unknown) => uncaught.push(error)
    process.on('uncaughtException', onUncaught)
    try {
      for (let i = 0; i < 5; i++) {
        const response = await safeFetch(
          `http://stream.test:${port}/`,
          {},
          {
            allowPrivate: true,
            resolve: async () => ['127.0.0.1'],
          },
        )
        await response.body?.cancel()
      }
      await new Promise((resolve) => setTimeout(resolve, 200))
      expect(uncaught).toEqual([])
    } finally {
      process.off('uncaughtException', onUncaught)
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    }
  })
})

/**
 * Whatever the destination answers is its problem, never this process's.
 * A status `new Response` refuses (600, 999, 000, 101) used to throw inside
 * the socket callback — an uncaught exception that killed the API — and a
 * 101 Upgrade left the promise pending forever, past any timeout.
 */
describe('answers a Response cannot hold', () => {
  let server: import('node:net').Server
  let port = 0
  let answer = ''

  beforeAll(async () => {
    const net = await import('node:net')
    server = net.createServer((socket) => {
      socket.on('error', () => {})
      socket.once('data', () => {
        socket.write(answer)
        if (!answer.includes('Upgrade')) socket.end()
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    port = (server.address() as AddressInfo).port
  })

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve))
  })

  const uncaught: unknown[] = []
  const record = (error: unknown) => uncaught.push(error)

  it.each([
    ['600', 'HTTP/1.1 600 Nope\r\ncontent-length: 2\r\n\r\nno'],
    ['999', 'HTTP/1.1 999 Nope\r\ncontent-length: 0\r\n\r\n'],
    ['000', 'HTTP/1.1 000 Nope\r\ncontent-length: 0\r\n\r\n'],
    ['101 without Upgrade', 'HTTP/1.1 101 Switching\r\n\r\n'],
    [
      '101 Upgrade',
      'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n',
    ],
  ])('status %s is an ordinary error, never a crash or a hang', async (_label, raw) => {
    answer = raw
    process.on('uncaughtException', record)
    try {
      const started = Date.now()
      await expect(
        safeFetch(
          `http://odd.test:${port}/`,
          { method: 'POST', body: '{}' },
          {
            allowPrivate: true,
            resolve: async () => ['127.0.0.1'],
            timeoutMs: 1500,
          },
        ),
      ).rejects.toThrow()
      expect(Date.now() - started).toBeLessThan(3000)
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(uncaught).toEqual([])
    } finally {
      process.off('uncaughtException', record)
    }
  })
})

/** Guard for the deadline after the answer: a body nobody reads does not hold its socket past it. */
describe('an abandoned response body', () => {
  it('gives the socket back at the deadline', async () => {
    const { createServer } = await import('node:http')
    const server = createServer((_request, response) => {
      response.writeHead(200)
      response.write('never finished')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as AddressInfo).port
    const open = () =>
      new Promise<number>((resolve, reject) =>
        server.getConnections((error, count) => (error ? reject(error) : resolve(count))),
      )

    for (let i = 0; i < 5; i++) {
      const response = await safeFetch(
        `http://slow.test:${port}/`,
        {},
        {
          allowPrivate: true,
          resolve: async () => ['127.0.0.1'],
          timeoutMs: 300,
        },
      )
      expect(response.ok).toBe(true)
    }
    expect(await open()).toBe(5)
    await new Promise((resolve) => setTimeout(resolve, 600))
    const left = await open()
    server.closeAllConnections()
    server.close()
    expect(left).toBe(0)
  })

  /**
   * Thirty webhook answers never read left thirty sockets open: the request's
   * listeners held the promise, and through it the Response, for as long as
   * the socket lived. Dropped now, the Response is collected and the socket goes.
   */
  it('gives the socket back when the response is collected', async () => {
    const { setFlagsFromString } = await import('node:v8')
    const { runInNewContext } = await import('node:vm')
    setFlagsFromString('--expose-gc')
    const gc = runInNewContext('gc') as () => void
    const { createServer } = await import('node:http')
    const server = createServer((_request, response) => {
      response.writeHead(200)
      response.write('never finished')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as AddressInfo).port
    const open = () =>
      new Promise<number>((resolve, reject) =>
        server.getConnections((error, count) => (error ? reject(error) : resolve(count))),
      )

    const drop = async () => {
      const response = await safeFetch(
        `http://slow.test:${port}/`,
        {},
        {
          allowPrivate: true,
          resolve: async () => ['127.0.0.1'],
        },
      )
      return response.ok
    }
    for (let i = 0; i < 6; i++) expect(await drop()).toBe(true)
    expect(await open()).toBe(6)
    for (let i = 0; i < 6; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100))
      gc()
    }
    await new Promise((resolve) => setTimeout(resolve, 300))
    const left = await open()
    server.closeAllConnections()
    server.close()
    // The very last one may still be held by the current job.
    expect(left).toBeLessThanOrEqual(1)
  })
})

/**
 * A chunked answer of one-byte chunks used to cost about a hundred bytes of
 * heap per byte of body, and stall the event loop for seconds: ten Typebot
 * calls at once took the process past its heap (exit 134).
 */
describe('a body sent in one-byte chunks', () => {
  let server: import('node:net').Server
  let port = 0
  let endless = true

  beforeAll(async () => {
    const net = await import('node:net')
    const piece = Buffer.from('1\r\nx\r\n'.repeat(16 * 1024))
    server = net.createServer((socket) => {
      socket.on('error', () => {})
      socket.once('data', () => {
        socket.write('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n')
        if (!endless) {
          socket.end(`${'1\r\nx\r\n'.repeat(3000)}0\r\n\r\n`)
          return
        }
        const pump = () => {
          while (!socket.destroyed && socket.write(piece)) {}
        }
        socket.on('drain', pump)
        pump()
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    port = (server.address() as AddressInfo).port
  })

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve))
  })

  const read = async (maxBytes: number) => {
    const response = await safeFetch(
      `http://tiny.test:${port}/`,
      {},
      {
        allowPrivate: true,
        resolve: async () => ['127.0.0.1'],
        maxBytes,
        timeoutMs: 20_000,
      },
    )
    return readBodyCapped(response, maxBytes)
  }

  it('reads a finished body whole, whatever its pieces', async () => {
    endless = false
    try {
      expect((await read(1024 * 1024)).toString()).toBe('x'.repeat(3000))
    } finally {
      endless = true
    }
  })

  it('ten Typebot calls at once stay within a few ceilings of memory and keep the loop free', async () => {
    const { monitorEventLoopDelay } = await import('node:perf_hooks')
    const { TypebotClient } = await import('../src/integrations/typebot/client')
    const cap = 1024 * 1024
    const lag = monitorEventLoopDelay({ resolution: 10 })
    const before = process.memoryUsage().heapUsed
    let peak = before
    const sampler = setInterval(() => {
      peak = Math.max(peak, process.memoryUsage().heapUsed)
    }, 20)
    lag.enable()
    const outcomes = await Promise.allSettled(
      Array.from({ length: 10 }, () =>
        new TypebotClient({ baseUrl: `http://tiny.test:${port}`, typebotId: 'flow' } as never, {
          allowPrivate: true,
          resolve: async () => ['127.0.0.1'],
        }).start('oi'),
      ),
    )
    lag.disable()
    clearInterval(sampler)

    for (const outcome of outcomes) expect(outcome.status).toBe('rejected')
    expect(peak - before).toBeLessThan(3 * 10 * cap)
    expect(lag.max / 1e6).toBeLessThan(200)
  }, 120_000)
})
