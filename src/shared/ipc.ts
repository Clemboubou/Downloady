/**
 * Contrat IPC partagé entre le process main et le renderer.
 * Source unique de vérité pour les noms de canaux et les types de payload.
 */
import type { AudioFormat, MediaProfile, VideoContainer } from './formats'

/** Canaux invoke (requête → réponse). */
export const IpcChannels = {
  // App / fenêtre
  GET_APP_VERSION: 'app:get-version',
  MINIMIZE: 'window:minimize',
  MAXIMIZE: 'window:maximize',
  CLOSE: 'window:close',
  PICK_DIRECTORY: 'dialog:pick-directory',
  OPEN_PATH: 'shell:open-path',
  SHOW_IN_FOLDER: 'shell:show-in-folder',
  OPEN_EXTERNAL: 'shell:open-external',
  OPEN_LOGS: 'shell:open-logs',

  // Binaires (yt-dlp / ffmpeg)
  BIN_STATUS: 'bin:status',
  BIN_ENSURE: 'bin:ensure',
  BIN_UPDATE_YTDLP: 'bin:update-ytdlp',

  // Extraction / téléchargement
  // Réglages
  SETTINGS_GET: 'settings:get',
  SETTINGS_SET: 'settings:set',

  ANALYZE_URL: 'extract:analyze',
  ANALYZE_BULK: 'extract:analyze-bulk',
  EXPAND_PLAYLIST: 'extract:expand-playlist',
  DOWNLOAD_START: 'download:start',
  DOWNLOAD_PAUSE: 'download:pause',
  DOWNLOAD_RESUME: 'download:resume',
  DOWNLOAD_CANCEL: 'download:cancel',
  DOWNLOAD_REMOVE: 'download:remove',
  DOWNLOAD_RETRY: 'download:retry',
  DOWNLOADS_LIST: 'download:list',
  DOWNLOADS_CLEAR_COMPLETED: 'download:clear-completed',

  // Édition média
  MEDIA_CONVERT_MP3: 'media:convert-mp3',
  MEDIA_TRIM: 'media:trim',

  // Navigateur intégré
  BROWSER_NAVIGATE: 'browser:navigate',
  BROWSER_BACK: 'browser:back',
  BROWSER_FORWARD: 'browser:forward',
  BROWSER_RELOAD: 'browser:reload',
  BROWSER_STOP: 'browser:stop',
  BROWSER_SET_BOUNDS: 'browser:set-bounds',
  BROWSER_SHOW: 'browser:show',
  BROWSER_HIDE: 'browser:hide',
  BROWSER_CLEAR_MEDIA: 'browser:clear-media',
  BROWSER_DOWNLOAD_MEDIA: 'browser:download-media',

  // Deep-link & mises à jour app
  CONSUME_DEEP_LINK: 'deeplink:consume',
  UPDATE_CHECK: 'update:check',
  UPDATE_DOWNLOAD: 'update:download',
  UPDATE_INSTALL: 'update:install'
} as const

/** Événements poussés main → renderer. */
export const IpcEvents = {
  DOWNLOAD_PROGRESS: 'download:progress',
  DOWNLOAD_UPDATED: 'download:updated',
  BIN_PROGRESS: 'bin:progress',
  BROWSER_NAV: 'browser:nav',
  BROWSER_MEDIA: 'browser:media',
  DEEP_LINK: 'deeplink:received',
  UPDATE_STATE: 'update:state'
} as const

/** État des mises à jour applicatives. */
export interface UpdateState {
  status: 'idle' | 'checking' | 'available' | 'downloading' | 'ready' | 'error' | 'none'
  version: string | null
  progress: number
  message: string | null
}

/** État de navigation du navigateur intégré. */
export interface BrowserNavState {
  url: string
  title: string
  loading: boolean
  canGoBack: boolean
  canGoForward: boolean
}

/** Un média détecté par le navigateur intégré. */
export interface DetectedMedia {
  url: string
  type: string
  pageUrl: string
  pageTitle: string
}

export interface Rect {
  x: number
  y: number
  width: number
  height: number
}

/** État d'un binaire géré par l'app. */
export interface BinaryStatus {
  name: 'yt-dlp' | 'ffmpeg' | 'ffprobe' | 'deno'
  installed: boolean
  version: string | null
  path: string | null
}

/** Réglages persistés de l'application. */
export interface SettingsData {
  /** Dossier de sortie ; null = <Téléchargements>/Downloady. */
  downloadDir: string | null
  /** Téléchargements simultanés (1–10). */
  concurrency: number
  /** Fragments HLS/DASH téléchargés en parallèle par téléchargement (1–16). */
  concurrentFragments: number
  /** Suffixe du template de nommage yt-dlp (-o). */
  filenameTemplate: string
  /** Canal de mise à jour yt-dlp. */
  ytdlpChannel: 'stable' | 'nightly'
  /** Mettre yt-dlp à jour au démarrage. */
  autoUpdateYtdlp: boolean
  /** Reprise automatique des échecs. */
  autoRetryEnabled: boolean
  autoRetryIntervalSec: number
  autoRetryMaxAttempts: number
  /** Proxy (http/https/socks5) ou chaîne vide. */
  proxy: string
  /** Navigateur source des cookies (''=aucun, 'firefox', 'chrome', 'edge'…). */
  cookiesFromBrowser: string
  /** Essayer d'autres clients YouTube en cas d'échec (tv, mweb…). */
  youtubeClientFallback: boolean
  /**
   * Profil de sortie :
   * - 'compatible' (défaut) : H.264 + AAC en MP4, audio extrait — importable
   *   dans Sony Vegas / Audacity ;
   * - 'max' : flux natifs (AV1/VP9 + Opus), meilleure qualité pour le simple
   *   visionnage, mais refusés par les logiciels de montage.
   */
  mediaProfile: MediaProfile
  /** Conteneur audio produit en mode compatible (Audacity ne lit pas le m4a sans FFmpeg externe). */
  audioFormat: AudioFormat
  /**
   * Conteneur vidéo produit en mode compatible (--merge-output-format).
   * Ignoré en « qualité maximale » : seul mkv y accepte VP9/AV1 + Opus.
   */
  videoContainer: VideoContainer
  /** Thème et langue (UI). */
  theme: 'system' | 'light' | 'dark'
  language: string
}

export const DEFAULT_SETTINGS: SettingsData = {
  downloadDir: null,
  concurrency: 3,
  concurrentFragments: 4,
  filenameTemplate: '%(title).200B [%(id)s].%(ext)s',
  ytdlpChannel: 'stable',
  autoUpdateYtdlp: true,
  autoRetryEnabled: false,
  autoRetryIntervalSec: 30,
  autoRetryMaxAttempts: 3,
  proxy: '',
  cookiesFromBrowser: '',
  youtubeClientFallback: true,
  mediaProfile: 'compatible',
  audioFormat: 'mp3',
  videoContainer: 'mp4',
  theme: 'dark',
  language: 'fr'
}

/** Un format téléchargeable exposé par yt-dlp. */
export interface MediaFormat {
  formatId: string
  ext: string
  note: string | null
  vcodec: string | null
  acodec: string | null
  width: number | null
  height: number | null
  fps: number | null
  filesize: number | null
  tbr: number | null
  abr: number | null
  protocol: string | null
  resolution: string | null
  /** kind dérivé pour l'UI. */
  kind: 'video' | 'audio' | 'progressive'
}

export interface SubtitleTrack {
  lang: string
  name: string
  auto: boolean
}

/** Métadonnées d'une URL analysée. */
export interface MediaInfo {
  id: string
  title: string
  uploader: string | null
  duration: number | null
  thumbnail: string | null
  webpageUrl: string
  extractor: string | null
  isPlaylist: boolean
  playlistCount: number | null
  formats: MediaFormat[]
  subtitles: SubtitleTrack[]
  /** Entrées de playlist (mode flat). */
  entries: { id: string; title: string; url: string; duration: number | null }[]
}

/** Résultat d'analyse d'une URL en lot (léger). */
export interface BulkAnalyzeResult {
  url: string
  status: 'ok' | 'error'
  title: string | null
  thumbnail: string | null
  heights: number[]
  hasAudio: boolean
  error: string | null
}

/** Résultat d'expansion d'une playlist. */
export interface PlaylistExpansion {
  title: string
  entries: { url: string; title: string; duration: number | null }[]
}

/** Requête de démarrage d'un téléchargement. */
export interface DownloadRequest {
  url: string
  title: string
  thumbnail: string | null
  /** Expression -f de yt-dlp (ex. "137+140", "bestaudio"). */
  formatSelector: string
  ext: string
  /** Type d'action (merge vidéo+audio, audio seul, etc.). */
  actionType: 'video' | 'audio' | 'progressive'
  subtitleLang: string | null
  /** Fichier cookies Netscape (session navigateur) — optionnel. */
  cookieFile?: string | null
  /** User-Agent à utiliser (cohérent avec les cookies) — optionnel. */
  userAgent?: string | null
}

export type DownloadStatus =
  | 'pending'
  | 'downloading'
  | 'paused'
  | 'processing'
  | 'completed'
  | 'error'

/** Ligne de téléchargement telle que persistée / affichée. */
export interface DownloadItem {
  id: string
  url: string
  title: string
  thumbnail: string | null
  ext: string
  formatSelector: string
  actionType: string
  subtitleLang: string | null
  status: DownloadStatus
  progress: number
  downloadedBytes: number
  totalBytes: number | null
  speed: number | null
  eta: number | null
  filePath: string | null
  errorMessage: string | null
  createdAt: number
}

/** Options de découpe (trim). */
export interface TrimRequest {
  start: number
  end: number
  fadeIn: number
  fadeOut: number
}

/** Progression poussée pendant un téléchargement. */
export interface DownloadProgress {
  id: string
  status: DownloadStatus
  progress: number
  downloadedBytes: number
  totalBytes: number | null
  speed: number | null
  eta: number | null
}
