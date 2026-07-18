/**
 * Contrat IPC partagé entre le process main et le renderer.
 * Source unique de vérité pour les noms de canaux et les types de payload.
 * (Phase 0 : squelette — enrichi au fil des phases.)
 */

/** Canaux invoke (requête → réponse). */
export const IpcChannels = {
  // App / système
  GET_APP_VERSION: 'app:get-version',
  MINIMIZE: 'window:minimize',
  MAXIMIZE: 'window:maximize',
  CLOSE: 'window:close',

  // Binaires (yt-dlp / ffmpeg)
  BIN_STATUS: 'bin:status',
  BIN_ENSURE: 'bin:ensure',

  // Extraction / téléchargement (Phase 1)
  ANALYZE_URL: 'extract:analyze',
  DOWNLOAD_START: 'download:start',
  DOWNLOAD_PAUSE: 'download:pause',
  DOWNLOAD_RESUME: 'download:resume',
  DOWNLOAD_CANCEL: 'download:cancel'
} as const

/** Événements poussés main → renderer. */
export const IpcEvents = {
  DOWNLOAD_PROGRESS: 'download:progress',
  DOWNLOAD_DONE: 'download:done',
  DOWNLOAD_ERROR: 'download:error',
  BIN_PROGRESS: 'bin:progress'
} as const

/** État d'un binaire géré par l'app. */
export interface BinaryStatus {
  name: 'yt-dlp' | 'ffmpeg' | 'deno'
  installed: boolean
  version: string | null
  path: string | null
}

/** Progression d'un téléchargement (dérivée de yt-dlp --progress-template). */
export interface DownloadProgress {
  id: string
  status: 'downloading' | 'processing' | 'finished' | 'error'
  downloadedBytes: number
  totalBytes: number | null
  speed: number | null
  eta: number | null
}
