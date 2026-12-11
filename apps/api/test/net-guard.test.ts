import { describe, expect, it } from 'vitest'
import { assertPublicTarget, guardedFetch, isPrivateAddress } from '../src/lib/net-guard'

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
      assertPublicTarget('http://chatwoot:3000/', { allowPrivate: true }),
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

  it('names the setting that opts back in', async () => {
    await expect(
      assertPublicTarget('http://10.0.0.1/', { optInSetting: 'MEDIA_URL_ALLOW_PRIVATE' }),
    ).rejects.toThrow('MEDIA_URL_ALLOW_PRIVATE=true')
  })
})

describe('guardedFetch: redirects are checked like the first address', () => {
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
    await guardedFetch('https://a.example.com/', {}, { ...publicDns, fetchImpl })
    expect(calls[0]?.init.redirect).toBe('manual')
  })

  it('refuses a public URL that redirects to loopback, without fetching it', async () => {
    const { calls, fetchImpl } = network({
      'https://a.example.com/': redirect('http://127.0.0.1:2900/v1/auth/bootstrap', 307),
      'http://127.0.0.1:2900/v1/auth/bootstrap': () => new Response('internal secret'),
    })

    await expect(
      guardedFetch(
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
      guardedFetch('https://a.example.com/', {}, { ...publicDns, fetchImpl }),
    ).rejects.toThrow('inside this server')
    expect(calls).toHaveLength(1)
  })

  it('follows a public redirect, and a 303 turns the POST into a GET', async () => {
    const { calls, fetchImpl } = network({
      'https://a.example.com/start': redirect('/next', 303),
      'https://a.example.com/next': () => new Response('done'),
    })
    const response = await guardedFetch(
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
    await guardedFetch(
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
    await guardedFetch(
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
      guardedFetch('https://a.example.com/', {}, { ...publicDns, fetchImpl, maxRedirects: 0 }),
    ).rejects.toThrow('does not follow')
  })

  it('stops after a few hops', async () => {
    const { fetchImpl } = network({
      'https://a.example.com/': redirect('https://a.example.com/'),
    })
    await expect(
      guardedFetch('https://a.example.com/', {}, { ...publicDns, fetchImpl }),
    ).rejects.toThrow('more than 3')
  })

  it('still checks every hop when private targets are allowed, only not the range', async () => {
    const { fetchImpl } = network({
      'http://chatwoot:3000/': redirect('file:///etc/passwd'),
    })
    await expect(
      guardedFetch('http://chatwoot:3000/', {}, { allowPrivate: true, fetchImpl }),
    ).rejects.toThrow('http or https')
  })
})
