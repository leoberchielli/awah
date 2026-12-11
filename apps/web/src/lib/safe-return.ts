/**
 * Where to go after signing in, from `?return=`: a path on this site, or the
 * default.
 *
 * A regex on the raw string kept being one character short. `//evil.example`
 * starts with a slash; `/\tevil` and `/\n/evil.example` passed `^\/[^/\\]`,
 * and the URL parser behind `location.assign` strips tab and newline, leaving
 * the protocol-relative `//evil.example` — off the site right after the
 * password was typed. So the value is parsed the way the browser will parse
 * it, and only what lands on this origin is used.
 */
export function safeReturnPath(raw: string | null, origin: string, fallback: string): string {
  if (!raw) return fallback
  let target: URL
  try {
    target = new URL(raw, origin)
  } catch {
    return fallback
  }
  // Only relative paths are meant to arrive here; a full URL is not one.
  if (!raw.startsWith('/') || target.origin !== new URL(origin).origin) return fallback
  return `${target.pathname}${target.search}${target.hash}`
}
