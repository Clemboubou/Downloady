/** Détecte si une URL cible YouTube (pour activer les stratégies de secours). */
export function isYoutube(url: string): boolean {
  try {
    const h = new URL(url).hostname.replace(/^www\./, '')
    return (
      h === 'youtube.com' ||
      h.endsWith('.youtube.com') ||
      h === 'youtu.be' ||
      h === 'music.youtube.com'
    )
  } catch {
    return false
  }
}

export type ErrorKind = 'bot' | 'nsig' | 'no-formats' | 'network' | 'unavailable' | 'unknown'

/** Classe un message d'erreur yt-dlp en catégorie exploitable. */
export function classifyError(message: string): ErrorKind {
  const m = message.toLowerCase()
  if (m.includes('sign in to confirm') || m.includes('not a bot') || m.includes('http error 403'))
    return 'bot'
  if (m.includes('nsig') || m.includes('signature')) return 'nsig'
  if (m.includes('requested format') || m.includes('no formats') || m.includes('no video formats'))
    return 'no-formats'
  if (
    m.includes('unable to download') ||
    m.includes('timed out') ||
    m.includes('connection') ||
    m.includes('temporary failure') ||
    m.includes('getaddrinfo')
  )
    return 'network'
  if (m.includes('private') || m.includes('unavailable') || m.includes('removed')) return 'unavailable'
  return 'unknown'
}

/** Un échec de ce type peut valoir la peine d'un autre client YouTube / retry. */
export function isRetriable(kind: ErrorKind): boolean {
  return kind === 'bot' || kind === 'nsig' || kind === 'no-formats' || kind === 'network'
}

/** Message utilisateur en français selon la catégorie. */
export function userMessage(kind: ErrorKind, fallback: string): string {
  switch (kind) {
    case 'bot':
      return 'YouTube demande une vérification (anti-bot). Essaie via le navigateur intégré ou des cookies.'
    case 'nsig':
      return 'Déchiffrement du flux impossible (nsig). Mets yt-dlp à jour et installe le runtime Deno.'
    case 'no-formats':
      return 'Aucun format téléchargeable trouvé pour cette page.'
    case 'network':
      return 'Problème réseau pendant le téléchargement.'
    case 'unavailable':
      return 'Média indisponible (privé, supprimé ou géo-restreint).'
    default:
      return fallback || 'Échec du téléchargement.'
  }
}
