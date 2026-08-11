import { contextBridge, ipcRenderer } from 'electron'
import { IpcChannels, IpcEvents } from '../shared/ipc'
import type {
  BinaryStatus,
  BulkAnalyzeResult,
  DownloadItem,
  DownloadRequest,
  MediaInfo,
  PlaylistExpansion,
  Rect,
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
    close: (): Promise<void> => ipcRenderer.invoke(IpcChannels.CLOSE)
  },
  system: {
    pickDirectory: (): Promise<string | null> => ipcRenderer.invoke(IpcChannels.PICK_DIRECTORY),
    openPath: (path: string): Promise<string> => ipcRenderer.invoke(IpcChannels.OPEN_PATH, path),
    showInFolder: (path: string): Promise<void> =>
      ipcRenderer.invoke(IpcChannels.SHOW_IN_FOLDER, path),
    openExternal: (url: string): Promise<void> =>
      ipcRenderer.invoke(IpcChannels.OPEN_EXTERNAL, url),
    openLogs: (): Promise<string> => ipcRenderer.invoke(IpcChannels.OPEN_LOGS)
  },
  binaries: {
    status: (): Promise<BinaryStatus[]> => ipcRenderer.invoke(IpcChannels.BIN_STATUS),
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
    expandPlaylist: (url: string): Promise<PlaylistExpansion> =>
      ipcRenderer.invoke(IpcChannels.EXPAND_PLAYLIST, url)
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
      ipcRenderer.invoke(IpcChannels.DOWNLOADS_CLEAR_COMPLETED)
  },
  media: {
    convertToMp3: (id: string): Promise<DownloadItem> =>
      ipcRenderer.invoke(IpcChannels.MEDIA_CONVERT_MP3, id),
    trim: (id: string, opts: TrimRequest): Promise<DownloadItem> =>
      ipcRenderer.invoke(IpcChannels.MEDIA_TRIM, id, opts)
  },
  deepLink: {
    consume: (): Promise<string | null> => ipcRenderer.invoke(IpcChannels.CONSUME_DEEP_LINK)
  },
  updates: {
    check: (): Promise<unknown> => ipcRenderer.invoke(IpcChannels.UPDATE_CHECK),
    download: (): Promise<void> => ipcRenderer.invoke(IpcChannels.UPDATE_DOWNLOAD),
    install: (): Promise<void> => ipcRenderer.invoke(IpcChannels.UPDATE_INSTALL)
  },
  browser: {
    navigate: (url: string): Promise<void> => ipcRenderer.invoke(IpcChannels.BROWSER_NAVIGATE, url),
    back: (): Promise<void> => ipcRenderer.invoke(IpcChannels.BROWSER_BACK),
    forward: (): Promise<void> => ipcRenderer.invoke(IpcChannels.BROWSER_FORWARD),
    reload: (): Promise<void> => ipcRenderer.invoke(IpcChannels.BROWSER_RELOAD),
    stop: (): Promise<void> => ipcRenderer.invoke(IpcChannels.BROWSER_STOP),
    setBounds: (rect: Rect): Promise<void> =>
      ipcRenderer.invoke(IpcChannels.BROWSER_SET_BOUNDS, rect),
    show: (): Promise<void> => ipcRenderer.invoke(IpcChannels.BROWSER_SHOW),
    hide: (): Promise<void> => ipcRenderer.invoke(IpcChannels.BROWSER_HIDE),
    clearMedia: (): Promise<void> => ipcRenderer.invoke(IpcChannels.BROWSER_CLEAR_MEDIA),
    downloadMedia: (media: {
      url: string
      title: string
      pageUrl: string
      /** Type détecté (extension ou content-type) : décide audio vs vidéo. */
      type: string
    }): Promise<DownloadItem> => ipcRenderer.invoke(IpcChannels.BROWSER_DOWNLOAD_MEDIA, media)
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
    onBrowserNav: (cb: (s: unknown) => void): Unsubscribe => {
      const l = (_: unknown, p: unknown): void => cb(p)
      ipcRenderer.on(IpcEvents.BROWSER_NAV, l)
      return () => ipcRenderer.removeListener(IpcEvents.BROWSER_NAV, l)
    },
    onBrowserMedia: (cb: (m: unknown) => void): Unsubscribe => {
      const l = (_: unknown, p: unknown): void => cb(p)
      ipcRenderer.on(IpcEvents.BROWSER_MEDIA, l)
      return () => ipcRenderer.removeListener(IpcEvents.BROWSER_MEDIA, l)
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
    }
  }
}

export type DownloadyApi = typeof api

// V3 : plus de repli « window.downloady = api » hors isolation. La fenêtre est
// créée avec contextIsolation + sandbox, donc cette branche était du code mort
// qui n'aurait servi qu'à exposer l'API entière à n'importe quelle page chargée
// sans isolation. Si l'exposition échoue, on le sait tout de suite.
contextBridge.exposeInMainWorld('downloady', api)
