import { describe, expect, it } from 'vitest'
import { safeReturnPath } from './safe-return'

const ORIGIN = 'https://awah.example.com'
const go = (raw: string | null) => safeReturnPath(raw, ORIGIN, '/operations')

describe('?return= after signing in', () => {
  it('keeps a path on this site', () => {
    expect(go('/sessions?tab=qr#top')).toBe('/sessions?tab=qr#top')
  })

  it.each([
    '//evil.example',
    '/\\evil.example',
    '/\t/evil.example',
    '/\n/evil.example',
    '/\r//evil.example',
    '\t//evil.example',
    'https://evil.example/',
    'javascript:alert(1)',
    'evil.example',
    // Dot segments that collapse into a protocol-relative path.
    '/.//evil.example',
    '/..//evil.example',
    '/%2e//evil.example',
    '/%2E%2E//evil.example',
    '/a/..//evil.example',
  ])('sends %j to the default instead of off the site', (raw) => {
    expect(go(raw)).toBe('/operations')
  })

  it('falls back when there is nothing', () => {
    expect(go(null)).toBe('/operations')
    expect(go('')).toBe('/operations')
  })
})
