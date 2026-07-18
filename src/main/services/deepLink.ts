/**
 * Analyse et validation stricte d'un deep-link downloady://process?url=<http(s)>.
 * L'URL n'est jamais navigée ni passée à un shell : elle est traitée comme donnée.
 */
export function parseDeepLink(raw: string | undefined | null): string | null {
  if (!raw || typeof raw !== 'string') return null
  if (raw.length > 8192) return null
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return null
  }
  if (u.protocol !== 'downloady:') return null
  // Accepte downloady://process?url=… et downloady:///process?url=…
  const action = u.hostname || u.pathname.replace(/^\/+/, '').split('/')[0]
  if (action !== 'process') return null
  const target = u.searchParams.get('url')
  if (!target) return null
  try {
    const t = new URL(target)
    if (t.protocol !== 'http:' && t.protocol !== 'https:') return null
    return t.toString()
  } catch {
    return null
  }
}

/** Extrait le premier argument downloady:// d'un tableau argv (Windows/Linux). */
export function findProtocolArg(argv: string[]): string | null {
  for (const a of argv) {
    if (typeof a === 'string' && a.startsWith('downloady://')) return a
  }
  return null
}
