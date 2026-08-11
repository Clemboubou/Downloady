import { app, shell, BrowserWindow, ipcMain, dialog } from 'electron'
import { join, resolve } from 'path'
import { rmSync } from 'fs'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import { IpcChannels, IpcEvents } from '../shared/ipc'
import type { DownloadRequest } from '../shared/ipc'
import type { SettingsData, Rect, TrimRequest } from '../shared/ipc'
import type { ActionType, MediaProfile } from '../shared/formats'
import {
  buildAudioSelector,
  buildVideoSelector,
  expectedExt,
  isAudioMediaType
} from '../shared/formats'
import { Logger } from './services/Logger'
import { BinaryManager } from './services/BinaryManager'
import { YtDlp } from './services/YtDlp'
import { DownloadsDB } from './services/DownloadsDB'
import { DownloadQueue } from './services/DownloadQueue'
import { Settings } from './services/Settings'
import { BrowserService } from './services/BrowserService'
import { CookieBridge } from './services/CookieBridge'
import { FFmpeg } from './services/FFmpeg'
import { MediaEditor } from './services/MediaEditor'
import { Updater } from './services/Updater'
import { parseDeepLink, findProtocolArg } from './services/deepLink'

const BROWSER_PARTITION = 'persist:downloady-browser'

let mainWindow: BrowserWindow | null = null
let updater: Updater
let pendingDeepLink: string | null = null

// Services (initialisés au ready).
let logger: Logger
let binaries: BinaryManager
let db: DownloadsDB
let ytdlp: YtDlp
let queue: DownloadQueue
let settings: Settings
let browser: BrowserService
let cookieBridge: CookieBridge
let ffmpeg: FFmpeg
let mediaEditor: MediaEditor

/** Message lisible d'une exception, pour le journal. */
function msg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

function send(channel: string, payload: unknown): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload)
  }
}

/** Valide un deep-link et le pousse au renderer (ou le met en attente). */
function forwardDeepLink(raw: string | null): void {
  const url = parseDeepLink(raw)
  if (!url) return
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents) {
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.focus()
    send(IpcEvents.DEEP_LINK, url)
  } else {
    pendingDeepLink = url
  }
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 480,
    minHeight: 300,
    show: false,
    frame: false,
    backgroundColor: '#1a1a2e',
    icon: join(__dirname, '../../build/icon.png'),
    titleBarStyle: process.platform === 'darwin' ? 'hidden' : 'default',
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      // V3 : le preload n'utilise que contextBridge + ipcRenderer, aucune API
      // Node. Le bac à sable coûte donc zéro fonctionnalité et retire au
      // renderer tout accès direct au système en cas de compromission.
      sandbox: true,
      contextIsolation: true,
      webSecurity: true
    }
  })

  mainWindow.on('ready-to-show', () => mainWindow?.show())

  // V5 : la vue du navigateur intégré vit dans cette fenêtre. Sans libération
  // explicite, ses webContents et ses hooks webRequest survivaient à la
  // fermeture (fuite mémoire, et rappels sur une fenêtre détruite).
  mainWindow.on('closed', () => {
    browser?.destroy()
    mainWindow = null
  })

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url)
    return { action: 'deny' }
  })

  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

/**
 * V2 : seuls les fichiers listés dans la base des téléchargements peuvent être
 * ouverts. `shell.openPath` lance le programme associé : accepter une chaîne
 * libre du renderer revenait à lui offrir l'exécution d'un binaire arbitraire.
 * L'UI n'ouvre de toute façon jamais autre chose qu'un `item.filePath`.
 */
function cheminOuvrable(path: unknown): string | null {
  if (typeof path !== 'string' || !path.trim()) return null
  if (db.knowsFilePath(path)) return path
  logger.warn('ipc', `ouverture refusée (chemin absent de la base) : ${path}`)
  return null
}

function registerHandlers(): void {
  // ── Fenêtre / système ──
  ipcMain.handle(IpcChannels.GET_APP_VERSION, () => app.getVersion())
  ipcMain.handle(IpcChannels.MINIMIZE, () => mainWindow?.minimize())
  ipcMain.handle(IpcChannels.MAXIMIZE, () => {
    if (!mainWindow) return
    mainWindow.isMaximized() ? mainWindow.unmaximize() : mainWindow.maximize()
  })
  ipcMain.handle(IpcChannels.CLOSE, () => mainWindow?.close())
  ipcMain.handle(IpcChannels.PICK_DIRECTORY, async () => {
    const res = await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'] })
    return res.canceled ? null : res.filePaths[0]
  })
  ipcMain.handle(IpcChannels.OPEN_PATH, async (_e, path: unknown) => {
    const p = cheminOuvrable(path)
    if (!p) return 'Chemin non autorisé : ce fichier ne provient pas de Downloady.'
    return shell.openPath(p)
  })
  ipcMain.handle(IpcChannels.SHOW_IN_FOLDER, (_e, path: unknown) => {
    const p = cheminOuvrable(path)
    if (p) shell.showItemInFolder(p)
  })
  ipcMain.handle(IpcChannels.OPEN_EXTERNAL, (_e, url: string) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url)
  })
  // Journal : c'est là que se lisent les arguments yt-dlp/ffmpeg et leur stderr.
  ipcMain.handle(IpcChannels.OPEN_LOGS, () => shell.openPath(logger.directory))

  // ── Binaires ──
  ipcMain.handle(IpcChannels.BIN_STATUS, () => binaries.status())
  ipcMain.handle(IpcChannels.BIN_ENSURE, async () => {
    await binaries.ensureAll((p) => send(IpcEvents.BIN_PROGRESS, p))
    return binaries.status()
  })
  ipcMain.handle(IpcChannels.BIN_UPDATE_YTDLP, async () => {
    const v = await binaries.updateYtdlp(
      (p) => send(IpcEvents.BIN_PROGRESS, p),
      settings.get('ytdlpChannel')
    )
    return v
  })

  // ── Réglages ──
  ipcMain.handle(IpcChannels.SETTINGS_GET, () => settings.getAll())
  // Le patch est validé clé par clé dans Settings.set (V2) : il vient du
  // renderer, donc jamais de confiance sur son contenu ni sur ses types.
  ipcMain.handle(IpcChannels.SETTINGS_SET, (_e, patch: unknown) =>
    settings.set(patch as Partial<SettingsData>)
  )

  // ── Extraction ──
  ipcMain.handle(IpcChannels.ANALYZE_URL, (_e, url: string) => ytdlp.analyze(url))
  ipcMain.handle(IpcChannels.ANALYZE_BULK, (_e, urls: string[]) => ytdlp.analyzeMany(urls))
  ipcMain.handle(IpcChannels.EXPAND_PLAYLIST, (_e, url: string) => ytdlp.expandPlaylist(url))

  // ── Téléchargements ──
  ipcMain.handle(IpcChannels.DOWNLOAD_START, (_e, req: DownloadRequest) => queue.add(req))
  ipcMain.handle(IpcChannels.DOWNLOAD_PAUSE, (_e, id: string) => queue.pause(id))
  ipcMain.handle(IpcChannels.DOWNLOAD_RESUME, (_e, id: string) => queue.resume(id))
  ipcMain.handle(IpcChannels.DOWNLOAD_CANCEL, (_e, id: string) => queue.cancel(id))
  ipcMain.handle(IpcChannels.DOWNLOAD_REMOVE, (_e, id: string) => queue.cancel(id))
  ipcMain.handle(IpcChannels.DOWNLOAD_RETRY, (_e, id: string) => queue.retry(id))
  ipcMain.handle(IpcChannels.DOWNLOADS_LIST, () => queue.list())
  ipcMain.handle(IpcChannels.DOWNLOADS_CLEAR_COMPLETED, () => queue.clearCompleted())

  // ── Deep-link & mises à jour ──
  ipcMain.handle(IpcChannels.CONSUME_DEEP_LINK, () => {
    const url = pendingDeepLink
    pendingDeepLink = null
    return url
  })
  ipcMain.handle(IpcChannels.UPDATE_CHECK, () => updater.check())
  ipcMain.handle(IpcChannels.UPDATE_DOWNLOAD, () => updater.download())
  ipcMain.handle(IpcChannels.UPDATE_INSTALL, () => updater.install())

  // ── Édition média ──
  ipcMain.handle(IpcChannels.MEDIA_CONVERT_MP3, (_e, id: string) => mediaEditor.convertToMp3(id))
  ipcMain.handle(IpcChannels.MEDIA_TRIM, (_e, id: string, opts: TrimRequest) =>
    mediaEditor.trim(id, opts)
  )

  // ── Navigateur intégré ──
  ipcMain.handle(IpcChannels.BROWSER_NAVIGATE, (_e, url: string) => {
    if (mainWindow) browser.navigate(mainWindow, url)
  })
  ipcMain.handle(IpcChannels.BROWSER_BACK, () => browser.back())
  ipcMain.handle(IpcChannels.BROWSER_FORWARD, () => browser.forward())
  ipcMain.handle(IpcChannels.BROWSER_RELOAD, () => browser.reload())
  ipcMain.handle(IpcChannels.BROWSER_STOP, () => browser.stop())
  ipcMain.handle(IpcChannels.BROWSER_SET_BOUNDS, (_e, rect: Rect) => browser.setBounds(rect))
  ipcMain.handle(IpcChannels.BROWSER_SHOW, () => {
    if (mainWindow) browser.show(mainWindow)
  })
  ipcMain.handle(IpcChannels.BROWSER_HIDE, () => browser.hide())
  ipcMain.handle(IpcChannels.BROWSER_CLEAR_MEDIA, () => browser.clearMedia())
  ipcMain.handle(
    IpcChannels.BROWSER_DOWNLOAD_MEDIA,
    async (_e, media: { url: string; title: string; pageUrl: string; type?: string }) => {
      // Réutilise les cookies + UA de la session navigateur (anti-blocage).
      const cookieFile = await cookieBridge.exportForUrl(media.url).catch(() => null)
      const userAgent = cookieBridge.userAgent()
      // La capture fabriquait une requête en dur ('best' / 'mp4' / 'progressive') :
      // le type détecté était ignoré et aucun conteneur n'était imposé. On repasse
      // par le même chemin que l'UI, à partir du type réellement détecté.
      const profile: MediaProfile = settings.get('mediaProfile') === 'max' ? 'max' : 'compatible'
      const audioFormat = settings.get('audioFormat') ?? 'mp3'
      const container = settings.get('videoContainer') ?? 'mp4'
      const action: ActionType = isAudioMediaType(media.type) ? 'audio' : 'video'
      return queue.add({
        url: media.url,
        title: media.title || media.url,
        thumbnail: null,
        formatSelector:
          action === 'audio' ? buildAudioSelector(profile) : buildVideoSelector(profile),
        ext: expectedExt(action, profile, audioFormat, container),
        actionType: action,
        subtitleLang: null,
        cookieFile,
        userAgent
      })
    }
  )
}

// ── Instance unique + protocole downloady:// ──
if (!app.requestSingleInstanceLock()) {
  app.quit()
}

app.on('second-instance', (_e, argv) => {
  forwardDeepLink(findProtocolArg(argv))
})

// macOS : deep-link via open-url.
app.on('open-url', (e, url) => {
  e.preventDefault()
  forwardDeepLink(url)
})

app.whenReady().then(() => {
  electronApp.setAppUserModelId('com.downloady.app')
  app.on('browser-window-created', (_, window) => optimizer.watchWindowShortcuts(window))

  // Enregistrement du protocole (variante dev avec chemin exécutable).
  if (process.defaultApp && process.argv.length >= 2) {
    app.setAsDefaultProtocolClient('downloady', process.execPath, [resolve(process.argv[1])])
  } else {
    app.setAsDefaultProtocolClient('downloady')
  }

  // Init des services.
  logger = new Logger(join(app.getPath('userData'), 'logs'))
  logger.info('app', `démarrage de Downloady v${app.getVersion()}`)
  settings = new Settings(logger)
  binaries = new BinaryManager(logger)
  db = new DownloadsDB(logger)
  db.reconcile()
  ytdlp = new YtDlp(binaries, settings, logger)
  queue = new DownloadQueue(
    ytdlp,
    db,
    settings,
    {
      onProgress: (p) => send(IpcEvents.DOWNLOAD_PROGRESS, p),
      onUpdated: (item) => send(IpcEvents.DOWNLOAD_UPDATED, item)
    },
    logger
  )
  ffmpeg = new FFmpeg(binaries, logger)
  mediaEditor = new MediaEditor(
    db,
    ffmpeg,
    binaries,
    (item) => send(IpcEvents.DOWNLOAD_UPDATED, item),
    logger
  )
  cookieBridge = new CookieBridge(BROWSER_PARTITION)
  browser = new BrowserService(
    BROWSER_PARTITION,
    {
      onNav: (state) => send(IpcEvents.BROWSER_NAV, state),
      onMedia: (media) => send(IpcEvents.BROWSER_MEDIA, media)
    },
    logger
  )
  updater = new Updater((s) => send(IpcEvents.UPDATE_STATE, s), logger)

  registerHandlers()
  createWindow()

  // Relance les téléchargements réconciliés (repassés en pending au boot).
  queue.kickstart()

  // Deep-link de démarrage à froid (Windows/Linux).
  forwardDeepLink(findProtocolArg(process.argv))

  // Tâches de fond, non bloquantes.
  if (binaries.hasYtdlp()) {
    binaries
      .ensureDeno((p) => send(IpcEvents.BIN_PROGRESS, p))
      .catch((e) => logger.warn('binaires', `installation de Deno ignorée : ${msg(e)}`))
    if (settings.get('autoUpdateYtdlp')) {
      binaries
        .updateYtdlp(undefined, settings.get('ytdlpChannel'))
        .catch((e) => logger.warn('binaires', `mise à jour yt-dlp ignorée : ${msg(e)}`))
    }
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('before-quit', () => {
  queue?.killAll()
  ffmpeg?.killAll()
  browser?.destroy()
  db?.close()
  // Purge les cookies de session temporaires (confidentialité).
  try {
    rmSync(join(app.getPath('userData'), 'tmp'), { recursive: true, force: true })
  } catch (e) {
    // Non bloquant, mais des cookies de session laissés sur le disque méritent
    // une trace : c'est un sujet de confidentialité.
    logger?.warn('app', `purge des cookies temporaires impossible : ${msg(e)}`)
  }
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
