import { contextBridge, ipcRenderer } from 'electron'
import { IpcChannels, IpcEvents } from '../shared/ipc'
import type {
  AnalyzeScope,
  BinaryStatus,
  BulkAnalyzeResult,
  ConvertTarget,
  DownloadItem,
  DownloadRequest,
  MediaInfo,
  MediaProbe,
  PlaylistExpansion,
  SettingsData,
  TrimRequest
} from '../shared/ipc'

type Unsubscribe = () => void

/**
 * API exposée au renderer via contextBridge (zero-trust).
 * Le renderer n'accède jamais directement à ipcRenderer.
 */
const api = {
  app: {
    getVersion: (): Promise<string> => ipcRenderer.invoke(IpcChannels.GET_APP_VERSION)
  },
  window: {
    minimize: (): Promise<void> => ipcRenderer.invoke(IpcChannels.MINIMIZE),
    maximize: (): Promise<void> => ipcRenderer.invoke(IpcChannels.MAXIMIZE),
    close: (): Promise<void> => ipcRenderer.invoke(IpcChannels.CLOSE),
    isMaximized: (): Promise<boolean> => ipcRenderer.invoke(IpcChannels.WINDOW_IS_MAXIMIZED)
  },
  system: {
    pickDirectory: (): Promise<string | null> => ipcRenderer.invoke(IpcChannels.PICK_DIRECTORY),
    openPath: (path: string): Promise<string> => ipcRenderer.invoke(IpcChannels.OPEN_PATH, path),
    showInFolder: (path: string): Promise<void> =>
      ipcRenderer.invoke(IpcChannels.SHOW_IN_FOLDER, path),
    openExternal: (url: string): Promise<void> =>
      ipcRenderer.invoke(IpcChannels.OPEN_EXTERNAL, url),
    openLogs: (): Promise<string> => ipcRenderer.invoke(IpcChannels.OPEN_LOGS),
    /** Ouvre le dossier de sortie courant dans l'explorateur ('' si OK, sinon message). */
    openDownloadDir: (): Promise<string> => ipcRenderer.invoke(IpcChannels.OPEN_DOWNLOAD_DIR),
    /** Texte du presse-papiers (lu côté main : le renderer est en bac à sable). */
    readClipboardText: (): Promise<string> => ipcRenderer.invoke(IpcChannels.CLIPBOARD_READ_TEXT)
  },
  binaries: {
    status: (): Promise<BinaryStatus[]> => ipcRenderer.invoke(IpcChannels.BIN_STATUS),
    ready: (): Promise<boolean> => ipcRenderer.invoke(IpcChannels.BIN_READY),
    ensure: (): Promise<BinaryStatus[]> => ipcRenderer.invoke(IpcChannels.BIN_ENSURE),
    updateYtdlp: (): Promise<string | null> => ipcRenderer.invoke(IpcChannels.BIN_UPDATE_YTDLP)
  },
  settings: {
    get: (): Promise<SettingsData> => ipcRenderer.invoke(IpcChannels.SETTINGS_GET),
    set: (patch: Partial<SettingsData>): Promise<SettingsData> =>
      ipcRenderer.invoke(IpcChannels.SETTINGS_SET, patch)
  },
  extract: {
    analyze: (url: string): Promise<MediaInfo> => ipcRenderer.invoke(IpcChannels.ANALYZE_URL, url),
    analyzeBulk: (urls: string[]): Promise<BulkAnalyzeResult[]> =>
      ipcRenderer.invoke(IpcChannels.ANALYZE_BULK, urls),
    expandPlaylist: (url: string, scope: AnalyzeScope = 'home'): Promise<PlaylistExpansion> =>
      ipcRenderer.invoke(IpcChannels.EXPAND_PLAYLIST, url, scope),
    /** Sans portée : toutes les analyses en cours. */
    cancel: (scope?: AnalyzeScope): Promise<void> =>
      ipcRenderer.invoke(IpcChannels.ANALYZE_CANCEL, scope)
  },
  downloads: {
    start: (req: DownloadRequest): Promise<DownloadItem> =>
      ipcRenderer.invoke(IpcChannels.DOWNLOAD_START, req),
    pause: (id: string): Promise<void> => ipcRenderer.invoke(IpcChannels.DOWNLOAD_PAUSE, id),
    resume: (id: string): Promise<void> => ipcRenderer.invoke(IpcChannels.DOWNLOAD_RESUME, id),
    cancel: (id: string): Promise<void> => ipcRenderer.invoke(IpcChannels.DOWNLOAD_CANCEL, id),
    remove: (id: string): Promise<void> => ipcRenderer.invoke(IpcChannels.DOWNLOAD_REMOVE, id),
    retry: (id: string): Promise<void> => ipcRenderer.invoke(IpcChannels.DOWNLOAD_RETRY, id),
    list: (): Promise<DownloadItem[]> => ipcRenderer.invoke(IpcChannels.DOWNLOADS_LIST),
    clearCompleted: (): Promise<void> =>
      ipcRenderer.invoke(IpcChannels.DOWNLOADS_CLEAR_COMPLETED),
    pauseAll: (): Promise<void> => ipcRenderer.invoke(IpcChannels.DOWNLOADS_PAUSE_ALL),
    resumeAll: (): Promise<void> => ipcRenderer.invoke(IpcChannels.DOWNLOADS_RESUME_ALL),
    retryFailed: (): Promise<void> => ipcRenderer.invoke(IpcChannels.DOWNLOADS_RETRY_FAILED)
  },
  media: {
    convertToMp3: (id: string): Promise<DownloadItem> =>
      ipcRenderer.invoke(IpcChannels.MEDIA_CONVERT_MP3, id),
    /** Convertit vers un autre format ; crée une NOUVELLE ligne, l'original est conservé. */
    convert: (id: string, target: ConvertTarget): Promise<DownloadItem> =>
      ipcRenderer.invoke(IpcChannels.MEDIA_CONVERT, id, target),
    trim: (id: string, opts: TrimRequest): Promise<DownloadItem> =>
      ipcRenderer.invoke(IpcChannels.MEDIA_TRIM, id, opts),
    /** Compresse sous une taille en octets ; crée une NOUVELLE ligne, l'original est conservé. */
    compress: (id: string, targetBytes: number): Promise<DownloadItem> =>
      ipcRenderer.invoke(IpcChannels.MEDIA_COMPRESS, id, targetBytes),
    /** Ouvre le sélecteur de fichier ; null si l'utilisateur annule. */
    addFile: (): Promise<DownloadItem | null> => ipcRenderer.invoke(IpcChannels.MEDIA_ADD_FILE),
    probe: (id: string): Promise<MediaProbe | null> =>
      ipcRenderer.invoke(IpcChannels.MEDIA_PROBE, id),
    /** Envoie le fichier à la corbeille et retire la ligne de la base. */
    delete: (id: string): Promise<void> => ipcRenderer.invoke(IpcChannels.MEDIA_DELETE, id)
  },
  deepLink: {
    consume: (): Promise<string | null> => ipcRenderer.invoke(IpcChannels.CONSUME_DEEP_LINK)
  },
  updates: {
    check: (): Promise<unknown> => ipcRenderer.invoke(IpcChannels.UPDATE_CHECK),
    download: (): Promise<void> => ipcRenderer.invoke(IpcChannels.UPDATE_DOWNLOAD),
    install: (): Promise<void> => ipcRenderer.invoke(IpcChannels.UPDATE_INSTALL)
  },
  events: {
    onDownloadProgress: (cb: (p: unknown) => void): Unsubscribe => {
      const l = (_: unknown, p: unknown): void => cb(p)
      ipcRenderer.on(IpcEvents.DOWNLOAD_PROGRESS, l)
      return () => ipcRenderer.removeListener(IpcEvents.DOWNLOAD_PROGRESS, l)
    },
    onDownloadUpdated: (cb: (item: unknown) => void): Unsubscribe => {
      const l = (_: unknown, p: unknown): void => cb(p)
      ipcRenderer.on(IpcEvents.DOWNLOAD_UPDATED, l)
      return () => ipcRenderer.removeListener(IpcEvents.DOWNLOAD_UPDATED, l)
    },
    onBinProgress: (cb: (p: unknown) => void): Unsubscribe => {
      const l = (_: unknown, p: unknown): void => cb(p)
      ipcRenderer.on(IpcEvents.BIN_PROGRESS, l)
      return () => ipcRenderer.removeListener(IpcEvents.BIN_PROGRESS, l)
    },
    onDeepLink: (cb: (url: string) => void): Unsubscribe => {
      const l = (_: unknown, url: unknown): void => cb(url as string)
      ipcRenderer.on(IpcEvents.DEEP_LINK, l)
      return () => ipcRenderer.removeListener(IpcEvents.DEEP_LINK, l)
    },
    onUpdateState: (cb: (s: unknown) => void): Unsubscribe => {
      const l = (_: unknown, p: unknown): void => cb(p)
      ipcRenderer.on(IpcEvents.UPDATE_STATE, l)
      return () => ipcRenderer.removeListener(IpcEvents.UPDATE_STATE, l)
    },
    onWindowMaximized: (cb: (maximized: boolean) => void): Unsubscribe => {
      const l = (_: unknown, m: unknown): void => cb(m === true)
      ipcRenderer.on(IpcEvents.WINDOW_MAXIMIZED, l)
      return () => ipcRenderer.removeListener(IpcEvents.WINDOW_MAXIMIZED, l)
    }
  }
}

export type DownloadyApi = typeof api

// V3 : plus de repli « window.downloady = api » hors isolation. La fenêtre est
// créée avec contextIsolation + sandbox, donc cette branche était du code mort
// qui n'aurait servi qu'à exposer l'API entière à n'importe quelle page chargée
// sans isolation. Si l'exposition échoue, on le sait tout de suite.
contextBridge.exposeInMainWorld('downloady', api)
