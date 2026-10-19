/** Longueur maximale du lien complet, puis de l'URL cible qu'il transporte. */
const MAX_LINK_LENGTH = 8192
const MAX_TARGET_LENGTH = 4096

/**
 * Analyse et validation stricte d'un deep-link downloady://process?url=<http(s)>.
 * L'URL n'est jamais navigée ni passée à un shell : elle est traitée comme donnée.
 *
 * POURQUOI autant de gardes : n'importe quelle page web peut déclencher ce lien
 * (un simple <a href="downloady://…">). Son contenu est donc hostile par défaut.
 */
export function parseDeepLink(raw: string | undefined | null): string | null {
  if (!raw || typeof raw !== 'string') return null
  if (raw.length > MAX_LINK_LENGTH) return null
  let u: URL
  try {
    u = new URL(raw.trim())
  } catch {
    return null
  }
  if (u.protocol !== 'downloady:') return null
  // Accepte downloady://process?url=… et downloady:///process?url=…
  const action = u.hostname || u.pathname.replace(/^\/+/, '').split('/')[0]
  if (action.toLowerCase() !== 'process') return null
  const target = u.searchParams.get('url')?.trim()
  if (!target || target.length > MAX_TARGET_LENGTH) return null
  // Un saut de ligne ou un caractère de contrôle n'a rien à faire dans une URL
  // (`new URL` les retire en silence, ce qui masquerait la manipulation).
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(target)) return null
  try {
    const t = new URL(target)
    if (t.protocol !== 'http:' && t.protocol !== 'https:') return null
    if (!t.hostname) return null
    return t.toString()
  } catch {
    return null
  }
}

/** Extrait le premier argument downloady:// d'un tableau argv (Windows/Linux). */
export function findProtocolArg(argv: string[]): string | null {
  if (!Array.isArray(argv)) return null
  for (const a of argv) {
    // Le schéma est insensible à la casse : « Downloady://… » saisi à la main
    // ou réécrit par un navigateur doit être reconnu aussi.
    if (typeof a === 'string' && /^downloady:\/\//i.test(a)) return a
  }
  return null
}
