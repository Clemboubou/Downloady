import { app, shell, BrowserWindow, ipcMain, dialog } from 'electron'
import { join } from 'path'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import { IpcChannels, IpcEvents } from '../shared/ipc'
import type { DownloadRequest } from '../shared/ipc'
import type { SettingsData } from '../shared/ipc'
import { BinaryManager } from './services/BinaryManager'
import { YtDlp } from './services/YtDlp'
import { DownloadsDB } from './services/DownloadsDB'
import { DownloadQueue } from './services/DownloadQueue'
import { Settings } from './services/Settings'

let mainWindow: BrowserWindow | null = null

// Services (initialisés au ready).
let binaries: BinaryManager
let db: DownloadsDB
let ytdlp: YtDlp
let queue: DownloadQueue
let settings: Settings

function send(channel: string, payload: unknown): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload)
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
    titleBarStyle: process.platform === 'darwin' ? 'hidden' : 'default',
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false,
      contextIsolation: true,
      webSecurity: true
    }
  })

  mainWindow.on('ready-to-show', () => mainWindow?.show())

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
  ipcMain.handle(IpcChannels.OPEN_PATH, (_e, path: string) => shell.openPath(path))
  ipcMain.handle(IpcChannels.SHOW_IN_FOLDER, (_e, path: string) => shell.showItemInFolder(path))
  ipcMain.handle(IpcChannels.OPEN_EXTERNAL, (_e, url: string) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url)
  })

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
  ipcMain.handle(IpcChannels.SETTINGS_SET, (_e, patch: Partial<SettingsData>) => settings.set(patch))

  // ── Extraction ──
  ipcMain.handle(IpcChannels.ANALYZE_URL, (_e, url: string) => ytdlp.analyze(url))

  // ── Téléchargements ──
  ipcMain.handle(IpcChannels.DOWNLOAD_START, (_e, req: DownloadRequest) => queue.add(req))
  ipcMain.handle(IpcChannels.DOWNLOAD_PAUSE, (_e, id: string) => queue.pause(id))
  ipcMain.handle(IpcChannels.DOWNLOAD_RESUME, (_e, id: string) => queue.resume(id))
  ipcMain.handle(IpcChannels.DOWNLOAD_CANCEL, (_e, id: string) => queue.cancel(id))
  ipcMain.handle(IpcChannels.DOWNLOAD_REMOVE, (_e, id: string) => queue.cancel(id))
  ipcMain.handle(IpcChannels.DOWNLOAD_RETRY, (_e, id: string) => queue.retry(id))
  ipcMain.handle(IpcChannels.DOWNLOADS_LIST, () => queue.list())
  ipcMain.handle(IpcChannels.DOWNLOADS_CLEAR_COMPLETED, () => queue.clearCompleted())
}

app.whenReady().then(() => {
  electronApp.setAppUserModelId('com.downloady.app')
  app.on('browser-window-created', (_, window) => optimizer.watchWindowShortcuts(window))

  // Init des services.
  settings = new Settings()
  binaries = new BinaryManager()
  db = new DownloadsDB()
  db.reconcile()
  ytdlp = new YtDlp(binaries, settings)
  queue = new DownloadQueue(ytdlp, db, settings, {
    onProgress: (p) => send(IpcEvents.DOWNLOAD_PROGRESS, p),
    onUpdated: (item) => send(IpcEvents.DOWNLOAD_UPDATED, item)
  })

  registerHandlers()
  createWindow()

  // Tâches de fond, non bloquantes.
  if (binaries.hasYtdlp()) {
    binaries.ensureDeno((p) => send(IpcEvents.BIN_PROGRESS, p)).catch(() => {})
    if (settings.get('autoUpdateYtdlp')) {
      binaries.updateYtdlp(undefined, settings.get('ytdlpChannel')).catch(() => {})
    }
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('before-quit', () => {
  queue?.killAll()
  db?.close()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
