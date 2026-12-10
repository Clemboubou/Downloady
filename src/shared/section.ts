/**
 * Extrait d'un média (« du début à la fin »), surtout utile pour les VOD Twitch
 * qui durent des heures. Partagé entre l'interface (saisie) et le moteur.
 */

/**
 * Lit une durée saisie : « 90 », « 1:30 », « 1:02:03 » ou « 1h02m03s ».
 * Renvoie des secondes, ou null si la saisie est illisible.
 */
export function parseTimecode(input: string): number | null {
  const s = input.trim().toLowerCase().replace(',', '.')
  if (!s) return null
  const hms = /^(?:(\d+)h)?(?:(\d+)m(?:in)?)?(?:(\d+(?:\.\d+)?)s?)?$/.exec(s)
  if (hms && /[hm]/.test(s)) {
    return Number(hms[1] ?? 0) * 3600 + Number(hms[2] ?? 0) * 60 + Number(hms[3] ?? 0)
  }
  const parts = s.split(':')
  if (parts.length > 3 || parts.some((p) => !/^\d+(?:\.\d+)?$/.test(p))) return null
  return parts.reduce((total, p) => total * 60 + Number(p), 0)
}

/**
 * Valeur transmise au moteur (« début-fin » en secondes), ou null pour le média
 * entier. `fin` vide = jusqu'à la fin ; `debut` vide = depuis le début.
 * Renvoie `undefined` si la saisie est invalide (fin avant début, texte illisible).
 */
export function buildSection(
  debut: string,
  fin: string,
  duration: number | null
): string | null | undefined {
  if (!debut.trim() && !fin.trim()) return null
  const start = debut.trim() ? parseTimecode(debut) : 0
  const end = fin.trim() ? parseTimecode(fin) : duration
  if (start === null || end === null || end === undefined) return undefined
  if (end <= start) return undefined
  if (duration && start >= duration) return undefined
  // Pas de fin au-delà de la durée : yt-dlp s'en accommode, mais autant rester net.
  const bornee = duration ? Math.min(end, Math.ceil(duration)) : end
  const n = (x: number): string => String(Math.round(x * 1000) / 1000)
  return `${n(start)}-${n(bornee)}`
}
