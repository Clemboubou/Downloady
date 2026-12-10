import type { ConvertTarget, DownloadRequest, TrimRequest } from '../../shared/ipc'
import { COMPRESS_MIN_BYTES } from '../../shared/compress'

/**
 * Validation des arguments reçus du renderer (V2).
 *
 * POURQUOI un module à part, sans import d'electron : le renderer est en bac à
 * sable, mais tout ce qu'il envoie finit en argument de yt-dlp/ffmpeg, en
 * requête SQL ou en chemin de fichier. Les types TypeScript des handlers ne
 * valent rien à l'exécution : un renderer compromis envoie ce qu'il veut. Ces
 * fonctions sont pures, donc testables telles quelles.
 */

/** Longueur maximale d'une URL acceptée (même borne que les deep-links). */
export const MAX_URL_LENGTH = 8192
/** Nombre maximal d'URL analysées en un seul lot. */
export const MAX_BULK_URLS = 2000

const CONVERT_TARGETS: readonly ConvertTarget[] = ['mp3', 'm4a', 'wav', 'mp4']
const ACTION_TYPES: readonly DownloadRequest['actionType'][] = ['video', 'audio', 'progressive']

/** Caractères de contrôle : jamais légitimes dans un titre, un sélecteur ou une URL. */
// eslint-disable-next-line no-control-regex
const CONTROLE = /[\u0000-\u001f\u007f]/

function estObjet(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/**
 * Identifiant de ligne : les ids sont des fragments d'UUID (hexadécimal et
 * tirets). On reste un peu plus large pour ne pas dépendre de leur longueur.
 */
export function asId(v: unknown): string | null {
  return typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v) ? v : null
}

/** URL http(s) bien formée et de longueur bornée, sinon null. */
export function asHttpUrl(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const s = v.trim()
  if (!s || s.length > MAX_URL_LENGTH || CONTROLE.test(s)) return null
  try {
    const u = new URL(s)
    return u.protocol === 'http:' || u.protocol === 'https:' ? s : null
  } catch {
    return null
  }
}

/** Texte libre borné (titre), sinon null. */
export function asText(v: unknown, max: number): string | null {
  if (typeof v !== 'string') return null
  return v.replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, max)
}

export function asConvertTarget(v: unknown): ConvertTarget | null {
  return CONVERT_TARGETS.includes(v as ConvertTarget) ? (v as ConvertTarget) : null
}

/**
 * Options de découpe : ces nombres sont recopiés tels quels dans les arguments
 * et les filtres ffmpeg (`afade=…:d=<fadeIn>`). Une chaîne à la place d'un
 * nombre permettait d'y injecter des options de filtre.
 */
export function asTrimRequest(v: unknown): TrimRequest | null {
  if (!estObjet(v)) return null
  const JOUR = 86_400
  const sec = (n: unknown): number | null =>
    typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 7 * JOUR ? n : null
  const start = sec(v.start)
  const end = sec(v.end)
  const fadeIn = sec(v.fadeIn)
  const fadeOut = sec(v.fadeOut)
  if (start === null || end === null || fadeIn === null || fadeOut === null) return null
  return { start, end, fadeIn, fadeOut }
}

/** Taille visée d'une compression, en octets (de 1 Mo à 100 To). */
export function asCompressTarget(v: unknown): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null
  return v >= COMPRESS_MIN_BYTES && v <= 1e14 ? Math.floor(v) : null
}

/**
 * Requête de téléchargement venant de l'UI.
 *
 * `cookieFile` et `userAgent` sont VOLONTAIREMENT écartés : l'UI ne les fournit
 * jamais. Or la
 * file supprime le `cookieFile` une fois le job fini et le passe à yt-dlp
 * (`--cookies`) : l'accepter du renderer revenait à lui offrir la suppression
 * et la lecture d'un fichier arbitraire.
 */
export function asDownloadRequest(v: unknown): DownloadRequest | null {
  if (!estObjet(v)) return null
  const url = asHttpUrl(v.url)
  if (!url) return null

  const formatSelector = typeof v.formatSelector === 'string' ? v.formatSelector.trim() : ''
  if (!formatSelector || formatSelector.length > 1000) return null
  // Passé en valeur de « -f » : ni option déguisée, ni caractère de contrôle.
  if (formatSelector.startsWith('-') || CONTROLE.test(formatSelector)) return null

  if (!ACTION_TYPES.includes(v.actionType as DownloadRequest['actionType'])) return null
  const actionType = v.actionType as DownloadRequest['actionType']

  const ext = typeof v.ext === 'string' && /^[A-Za-z0-9]{1,16}$/.test(v.ext) ? v.ext : null
  if (!ext) return null

  let subtitleLang: string | null = null
  if (v.subtitleLang !== null && v.subtitleLang !== undefined && v.subtitleLang !== '') {
    // Valeur de « --sub-langs » : codes de langue, éventuellement en liste ou
    // avec joker (« fr », « en-US », « fr.*,en »).
    if (typeof v.subtitleLang !== 'string' || !/^[A-Za-z0-9_.,*-]{1,64}$/.test(v.subtitleLang)) {
      return null
    }
    if (v.subtitleLang.startsWith('-')) return null
    subtitleLang = v.subtitleLang
  }

  // Valeur de « --download-sections *début-fin » : deux nombres de secondes, le
  // second après le premier. Toute autre forme (« 10:00-20:00 », option) est refusée.
  let section: string | null = null
  if (v.section !== null && v.section !== undefined && v.section !== '') {
    const m =
      typeof v.section === 'string' ? /^(\d{1,6}(?:\.\d{1,3})?)-(\d{1,6}(?:\.\d{1,3})?)$/.exec(v.section) : null
    if (!m || Number(m[2]) <= Number(m[1])) return null
    section = m[0]
  }

  const title = asText(v.title, 500)?.trim() || url
  // La miniature est affichée par le renderer (<img>) : seules les URL web passent.
  const thumbnail = asHttpUrl(v.thumbnail)

  return { url, title, thumbnail, formatSelector, ext, actionType, subtitleLang, section }
}

/**
 * Liste d'URL d'une analyse en lot. Les positions sont conservées (le résultat
 * est rendu dans le même ordre) : une entrée invalide devient une chaîne vide,
 * que l'analyse rejette proprement ligne par ligne.
 */
export function asUrlList(v: unknown): string[] | null {
  if (!Array.isArray(v)) return null
  return v
    .slice(0, MAX_BULK_URLS)
    .map((u) => (typeof u === 'string' && u.length <= MAX_URL_LENGTH ? u.trim() : ''))
}
