/** Détecte si une URL cible YouTube (pour activer les stratégies de secours). */
export function isYoutube(url: string): boolean {
  try {
    const h = new URL(url).hostname.replace(/^www\./, '')
    return (
      h === 'youtube.com' ||
      h.endsWith('.youtube.com') ||
      h === 'youtu.be' ||
      h === 'music.youtube.com' ||
      // Lecteur intégré « sans cookies » : même extracteur, mêmes blocages.
      h === 'youtube-nocookie.com'
    )
  } catch {
    return false
  }
}

export type ErrorKind =
  | 'bot'
  | 'nsig'
  | 'no-formats'
  | 'network'
  | 'unavailable'
  | 'private'
  | 'age'
  | 'geo'
  | 'rate-limit'
  | 'login'
  | 'live'
  | 'drm'
  | 'unsupported'
  | 'disk'
  | 'file-access'
  | 'ffmpeg'
  | 'binary'
  | 'crash'
  | 'cookies'
  | 'postprocess'
  | 'extractor'
  | 'bad-output'
  | 'timeout'
  | 'unknown'

/** Erreur déjà classée et traduite : `message` est directement affichable. */
export class YtDlpError extends Error {
  constructor(
    readonly kind: ErrorKind,
    message: string
  ) {
    super(message)
    this.name = 'YtDlpError'
  }
}

/** Lignes « ERROR: … » d'une sortie yt-dlp (vide si aucune). */
function errorLines(message: string): string[] {
  return message
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith('ERROR:'))
}

/**
 * Texte sur lequel classer. POURQUOI : la file transmet la FIN de stderr, qui
 * mêle les avertissements à l'erreur. Un « WARNING: nsig extraction failed »
 * sans conséquence faisait passer une vidéo privée pour un souci de signature.
 * Quand yt-dlp a écrit une ligne ERROR, c'est elle seule qui fait foi.
 */
function relevantText(message: string): string {
  const lines = errorLines(message)
  return (lines.length ? lines.join('\n') : message).toLowerCase()
}

const has = (m: string, ...needles: string[]): boolean => needles.some((n) => m.includes(n))

/** Classe un message d'erreur yt-dlp en catégorie exploitable. */
export function classifyError(message: string): ErrorKind {
  const m = relevantText(message ?? '')

  // Messages de DownloadQueue.validateOutput (fichier absent, vide, résidu) :
  // yt-dlp est sorti en code 0 sans rien livrer. Testés en premier, car ils
  // contiennent le chemin — donc le titre, qui peut contenir n'importe quel mot.
  if (
    has(
      m,
      'aucun fichier produit',
      'fichier introuvable après téléchargement',
      'fichier vide (0 octet)',
      'téléchargement incomplet (résidu',
      'fichier illisible :',
      'fichier sans extension :'
    )
  )
    return 'bad-output'

  // yt-dlp.exe mort avant d'avoir commencé (exe abîmé ou changé en cours de route,
  // antivirus) : une pile Python qui n'apprend rien à l'utilisateur.
  if (
    has(m, 'failed to execute script', 'incorrect header check', '[pyi-', 'pyimod0', 'pyiboot0')
  )
    return 'crash'

  // Erreurs système : elles aussi citent le chemin du fichier, on les traite
  // donc avant toute recherche de mot-clé « éditorial » (private, live…).
  if (m.includes('enoent') && m.includes('spawn')) return 'binary'
  if (
    has(m, 'no space left', 'errno 28', 'not enough space on the disk', 'winerror 112', 'disk full')
  )
    return 'disk'
  if (
    has(
      m,
      'permission denied',
      'access is denied',
      'errno 13',
      'winerror 5]',
      'winerror 32',
      'being used by another process',
      'unable to rename file',
      'unable to open for writing'
    )
  )
    return 'file-access'
  if (
    has(m, 'ffmpeg not found', 'ffmpeg is not installed', 'ffmpeg could not be found') ||
    (m.includes('ffprobe') && m.includes('not found'))
  )
    return 'ffmpeg'
  if (
    has(m, 'cookie database', 'cookies database', 'failed to decrypt with dpapi') ||
    (m.includes('cookie') && has(m, 'could not find', 'could not copy', 'failed to load'))
  )
    return 'cookies'

  if (/\bdrm\b/.test(m)) return 'drm'
  // Avant 'bot' : « Sign in to confirm your age » contient « sign in to confirm ».
  if (has(m, 'confirm your age', 'age-restricted', 'age restricted', 'inappropriate for some users'))
    return 'age'
  if (has(m, 'sign in to confirm', 'not a bot')) return 'bot'
  if (
    has(m, 'http error 429', 'too many requests', 'rate-limit', 'rate limit', 'try again later')
  )
    return 'rate-limit'
  if (has(m, 'members-only', 'members only', 'join this channel')) return 'login'
  // Avant 'login' : « Private video. Sign in if you've been granted access ».
  if (has(m, 'private video', 'video is private', 'is private')) return 'private'
  if (
    has(
      m,
      'login required',
      'log in',
      'sign in',
      'registered users',
      'use --cookies',
      'requires payment',
      'premium',
      'subscribers only',
      'http error 401'
    )
  )
    return 'login'
  if (
    has(m, 'in your country', 'from your location', 'in your region', 'not available in your') ||
    /geo[- ]?(restrict|block)/.test(m)
  )
    return 'geo'
  if (
    has(
      m,
      'will begin in',
      'premieres in',
      'premiere will begin',
      'not currently live',
      'has not started',
      'is offline',
      'is upcoming'
    )
  )
    return 'live'
  if (has(m, 'unsupported url', 'is not a valid url', 'no suitable extractor')) return 'unsupported'
  if (m.includes('http error 403')) return 'bot'
  if (has(m, 'nsig', 'signature')) return 'nsig'
  if (has(m, 'requested format', 'no formats', 'no video formats')) return 'no-formats'
  // Avant 'network' : « Unable to download webpage: HTTP Error 404 » n'est pas
  // une panne réseau, réessayer ne sert à rien.
  if (has(m, 'http error 404', 'http error 410')) return 'unavailable'
  if (
    has(
      m,
      'unable to download',
      'timed out',
      'connection',
      'temporary failure',
      'getaddrinfo',
      'name resolution',
      'network is unreachable',
      'remote end closed',
      'incompleteread',
      'winerror 10054',
      'winerror 10060',
      'ssl:',
      'http error 5'
    )
  )
    return 'network'
  if (
    has(m, 'private', 'unavailable', 'removed', 'deleted', 'does not exist', 'account has been terminated')
  )
    return 'unavailable'
  if (has(m, 'postprocessing', 'conversion failed', 'sponsorblock')) return 'postprocess'
  if (has(m, 'unable to extract', 'please report this issue', 'latest version')) return 'extractor'
  return 'unknown'
}

/** Un échec de ce type peut valoir la peine d'un autre client YouTube / retry. */
export function isRetriable(kind: ErrorKind): boolean {
  return (
    kind === 'bot' ||
    kind === 'nsig' ||
    kind === 'no-formats' ||
    kind === 'network' ||
    // Certains clients (tv, android_vr) passent la barrière d'âge.
    kind === 'age' ||
    kind === 'extractor' ||
    // Fichier absent/vide malgré un code 0 : un autre client sert d'autres flux.
    kind === 'bad-output'
  )
}

/**
 * Échec DÉFINITIF : relancer plus tard donnera le même résultat tant que
 * l'utilisateur n'a rien changé (cookies, disque, URL…). Sert à ne pas brûler
 * le budget d'auto-retry sur une vidéo privée ou un disque plein.
 */
export function isPermanent(kind: ErrorKind): boolean {
  return (
    kind === 'private' ||
    kind === 'login' ||
    kind === 'age' ||
    kind === 'geo' ||
    kind === 'drm' ||
    kind === 'unsupported' ||
    kind === 'unavailable' ||
    kind === 'live' ||
    kind === 'disk' ||
    kind === 'ffmpeg' ||
    kind === 'binary' ||
    kind === 'cookies'
  )
}

/**
 * Réduit une sortie yt-dlp à sa ligne utile. POURQUOI : faute de catégorie
 * connue, l'interface recevait les 4000 derniers caractères de stderr,
 * avertissements compris — illisible dans une ligne de la file.
 */
export function cleanDetail(message: string): string {
  const all = (message ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  const errors = all.filter((l) => l.startsWith('ERROR:'))
  const autres = all.filter((l) => !l.startsWith('WARNING:'))
  const line = errors.at(-1) ?? autres.at(-1) ?? all.at(-1) ?? ''
  const net = line
    .replace(/^ERROR:\s*/, '')
    // Préfixe « [youtube] dQw4w9WgXcQ: » : du bruit pour l'utilisateur.
    .replace(/^\[[^\]]+\]\s*(?:[\w-]+:\s+)?/, '')
    .replace(/[;.]?\s*please report this issue[\s\S]*$/i, '')
    .trim()
  return net.length > 300 ? `${net.slice(0, 299)}…` : net
}

/** Message utilisateur en français selon la catégorie. */
export function userMessage(kind: ErrorKind, fallback: string): string {
  switch (kind) {
    case 'bot':
      return 'YouTube demande une vérification (anti-bot). Choisir un navigateur source des cookies dans Paramètres > Réseau.'
    case 'nsig':
      return 'Déchiffrement du flux impossible (nsig). Mets yt-dlp à jour et installe le runtime Deno.'
    case 'no-formats':
      return 'Aucun format téléchargeable trouvé pour cette page.'
    case 'network':
      return 'Problème réseau pendant le téléchargement. Vérifie ta connexion puis réessaie.'
    case 'unavailable':
      return 'Média indisponible (supprimé ou introuvable).'
    case 'private':
      return 'Vidéo privée. Connecte-toi au compte autorisé (cookies du navigateur, dans les Réglages).'
    case 'age':
      return 'Vidéo soumise à une limite d’âge. Active les cookies d’un navigateur connecté (Réglages).'
    case 'geo':
      return 'Média bloqué dans ton pays. Renseigne un proxy ou un VPN du bon pays (Réglages).'
    case 'rate-limit':
      return 'Trop de requêtes : le site te limite. Patiente quelques minutes avant de réessayer.'
    case 'login':
      return 'Connexion requise (compte, abonnement ou contenu réservé aux membres). Active les cookies du navigateur (Réglages).'
    case 'live':
      return 'Ce direct ou cette première n’a pas encore commencé. Réessaie une fois la diffusion lancée.'
    case 'drm':
      return 'Média protégé par DRM : téléchargement impossible.'
    case 'unsupported':
      return 'Site ou adresse non pris en charge.'
    case 'disk':
      return 'Espace disque insuffisant. Libère de la place ou change de dossier de sortie.'
    case 'file-access':
      return 'Écriture du fichier refusée (fichier ouvert ailleurs ou dossier protégé). Ferme le fichier ou change de dossier.'
    case 'ffmpeg':
      return 'ffmpeg est introuvable. Réinstalle les composants depuis les Réglages.'
    case 'binary':
      return 'yt-dlp est introuvable. Réinstalle les composants depuis les Réglages.'
    case 'crash':
      return 'yt-dlp n’a pas pu démarrer. Réessaie ; si ça recommence, mets-le à jour (Réglages) ou autorise son dossier dans l’antivirus.'
    case 'cookies':
      return 'Lecture des cookies du navigateur impossible. Ferme ce navigateur, ou choisis Firefox dans les Réglages.'
    case 'postprocess':
      return 'Le traitement final (ffmpeg) a échoué. Réessaie, ou change de format de sortie.'
    case 'extractor':
      return 'Extraction impossible : le site a sans doute changé. Mets yt-dlp à jour (Réglages).'
    case 'timeout':
      return 'L’analyse a pris trop de temps. Vérifie ta connexion puis réessaie.'
    default:
      // 'bad-output' porte déjà un message français écrit par la file.
      return cleanDetail(fallback) || 'Échec du téléchargement.'
  }
}

/** Raccourci : texte brut de yt-dlp → erreur classée et traduite. */
export function toYtDlpError(raw: string): YtDlpError {
  const kind = classifyError(raw)
  return new YtDlpError(kind, userMessage(kind, raw))
}
