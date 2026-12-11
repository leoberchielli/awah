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

  /*
   * The path after dot-segment removal can itself be protocol-relative:
   * `/.//evil.example`, `/..//evil.example` and `/%2e//evil.example` all come
   * out as `//evil.example`, which the browser reads as another host. So the
   * result is judged again, as the string that will be navigated to.
   */
  const path = `${target.pathname}${target.search}${target.hash}`
  if (path.startsWith('//') || path.startsWith('/\\')) return fallback
  if (new URL(path, origin).origin !== new URL(origin).origin) return fallback
  return path
}
