import { cn, ipcErrorMessage } from '@lib/utils'

/**
 * Outils communs à l'accueil et au panneau « en masse » : validation d'URL,
 * lecture d'une liste collée, message d'erreur d'analyse.
 *
 * Ces contrôles ne servent qu'au confort (message immédiat, compteur) : la
 * vraie validation reste côté main (assertSafeUrl), le renderer n'étant pas
 * une source de confiance.
 */

/*
 * Classes de contrôles de la charte. Le focus clavier vient de la règle globale
 * `:focus-visible` (main.css) : aucun anneau n'est redéfini ici.
 */

/** Champ de saisie ou liste déroulante (32 px). */
export const fieldClass =
  'no-drag h-8 rounded-md border border-input bg-card px-2.5 text-sm placeholder:text-muted-foreground'

/** Cadre d'un sélecteur segmenté. */
export const segmentedClass = 'no-drag inline-flex shrink-0 rounded-md border border-input p-0.5'

/** Segment d'un sélecteur segmenté. */
export const segmentClass = (active: boolean): string =>
  cn(
    'h-7 rounded-[3px] px-2.5 text-sm transition-colors duration-100',
    active ? 'bg-accent font-semibold' : 'text-muted-foreground hover:text-foreground'
  )

/** Lien en ligne : jamais en couleur d'accent, souligné. */
export const linkClass =
  'no-drag rounded-xs text-foreground underline underline-offset-2 transition-colors duration-100 hover:text-muted-foreground'

/** Presse-papiers lu côté main ; repli sur l'API web si le canal n'est pas servi. */
export async function readClipboard(): Promise<string> {
  try {
    return (await window.downloady.system.readClipboardText()) ?? ''
  } catch {
    try {
      return await navigator.clipboard.readText()
    } catch {
      return ''
    }
  }
}

/**
 * URL http(s) propre, ou null. Accepte « youtube.com/watch?v=… » sans schéma :
 * c'est ce que donne un copier-coller depuis une barre d'adresse tronquée.
 */
export function normalizeUrl(raw: string): string | null {
  let value = raw.trim().replace(/^["'<]+|["'>,;]+$/g, '').trim()
  if (!value || /\s/.test(value)) return null
  if (!/^[a-z][a-z0-9+.-]*:/i.test(value)) {
    if (!/^[\w-]+(\.[\w-]+)+([/?#:]|$)/.test(value)) return null
    value = `https://${value}`
  }
  try {
    const u = new URL(value)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
    // « https://x » passe new URL : on exige un vrai nom d'hôte.
    if (!u.hostname.includes('.') && u.hostname !== 'localhost') return null
    return u.href
  } catch {
    return null
  }
}

export interface ParsedUrlList {
  /** URL valides, dans l'ordre, sans doublon. */
  urls: string[]
  /** Lignes non vides où aucune URL n'a été trouvée. */
  invalid: string[]
  /** Nombre de répétitions écartées. */
  duplicates: number
}

/**
 * Lit un collage multi-lignes ou un CSV. Une ligne peut porter plusieurs
 * colonnes (titre;url;…) : on garde toutes les cellules qui sont des URL.
 */
export function parseUrlList(text: string): ParsedUrlList {
  const seen = new Set<string>()
  const invalid: string[] = []
  let duplicates = 0
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let found = false
    for (const cell of trimmed.split(/[\s,;|]+/)) {
      // Sans schéma, une cellule de CSV (« titre.final ») passerait pour un domaine.
      if (!/^["'<]*https?:\/\//i.test(cell)) continue
      const url = normalizeUrl(cell)
      if (!url) continue
      found = true
      if (seen.has(url)) duplicates++
      else seen.add(url)
    }
    if (!found) {
      // Ligne unique sans schéma (« youtube.com/… ») : tolérée comme sur l'accueil.
      const url = normalizeUrl(trimmed)
      if (url) {
        if (seen.has(url)) duplicates++
        else seen.add(url)
      } else invalid.push(trimmed)
    }
  }
  return { urls: [...seen], invalid, duplicates }
}

/** L'URL désigne-t-elle une playlist entière (et non une vidéo dans une playlist) ? */
export function isPlaylistUrl(url: string): boolean {
  try {
    const u = new URL(url)
    return /(^|\.)youtube\.com$/i.test(u.hostname) && u.pathname === '/playlist' && u.searchParams.has('list')
  } catch {
    return false
  }
}

/** Vidéo ouverte depuis une playlist (« watch?v=…&list=… ») : la liste entière est proposable. */
export function hasPlaylistParam(url: string): boolean {
  try {
    const u = new URL(url)
    return u.searchParams.has('list') && !isPlaylistUrl(url)
  } catch {
    return false
  }
}

/**
 * Message utile d'un échec yt-dlp.
 *
 * POURQUOI : l'erreur d'execFile commence par « Command failed: <chemin de
 * yt-dlp> <tous les arguments> » et ne donne la raison (« ERROR: … Video
 * unavailable ») qu'à la fin. ipcErrorMessage tronque à 300 caractères : sans
 * cette extraction on n'affichait que la ligne de commande.
 */
export function analyzeErrorMessage(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e ?? '')
  if (!raw.trim()) return ''
  const lines = [...raw.matchAll(/ERROR:\s*(.+)/g)].map((m) => m[1].trim())
  const last = lines[lines.length - 1]
  if (last) return last.replace(/^\[[^\]]+\]\s*\S+:\s*/, '').slice(0, 300)
  const message = ipcErrorMessage(e)
  // Pas de ligne ERROR (délai dépassé, processus tué) : la ligne de commande
  // n'apprend rien, l'appelant affiche son texte générique.
  return /^Command failed/i.test(message) ? '' : message
}
