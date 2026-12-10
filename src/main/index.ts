import {
  app,
  shell,
  BrowserWindow,
  ipcMain,
  dialog,
  clipboard,
  nativeTheme,
  screen,
  session
} from 'electron'
import { join, resolve } from 'path'
import { existsSync, mkdirSync, rmSync } from 'fs'
import { pathToFileURL } from 'url'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import { IpcChannels, IpcEvents } from '../shared/ipc'
import type { AnalyzeScope, SettingsData } from '../shared/ipc'
import { Logger } from './services/Logger'
import { BinaryManager } from './services/BinaryManager'
import { YtDlp } from './services/YtDlp'
import { DownloadsDB } from './services/DownloadsDB'
import { DownloadQueue } from './services/DownloadQueue'
import { Settings } from './services/Settings'
import { FFmpeg } from './services/FFmpeg'
import { MediaEditor } from './services/MediaEditor'
import { Updater } from './services/Updater'
import { parseDeepLink, findProtocolArg } from './services/deepLink'
import { AppTray } from './services/Tray'
import { WindowStateStore } from './services/WindowState'
import { CompletionNotifier } from './services/CompletionNotifier'
import { TaskbarProgress } from './services/TaskbarProgress'
import {
  asConvertTarget,
  asDownloadRequest,
  asHttpUrl,
  asId,
  asTrimRequest,
  asCompressTarget,
  asUrlList
} from './services/ipcValidation'

/** Taille par défaut et plancher de la fenêtre principale. */
const WINDOW_DEFAULTS = { width: 1280, height: 800, minWidth: 480, minHeight: 300 }

/** Fond de la fenêtre avant le premier rendu : jetons `--background` de main.css. */
const BACKGROUND = { dark: '#131211', light: '#fbfaf8' }

/** Taille maximale du texte du presse-papiers rendu au renderer. */
const CLIPBOARD_MAX_CHARS = 200_000

/**
 * Icône utilisée à l'exécution (fenêtre, zone de notification).
 *
 * POURQUOI pas `build/icon.png` : `build/` est le dossier `buildResources`
 * d'electron-builder, il n'est PAS embarqué dans le paquet. L'icône
 * fonctionnait en dev et disparaissait une fois l'app installée. `resources/`
 * est embarqué et sorti de l'archive (`asarUnpack`), d'où le remplacement.
 */
const ICON_PATH = join(__dirname, '../../resources/icon.png').replace(
  'app.asar',
  'app.asar.unpacked'
)

/** Page de l'application une fois empaquetée. */
const RENDERER_FILE = join(__dirname, '../renderer/index.html')

let mainWindow: BrowserWindow | null = null
let updater: Updater
let pendingDeepLink: string | null = null
/** Vrai dès qu'on quitte pour de bon : la fermeture de la fenêtre n'est plus interceptée. */
let quitting = false
let cleanedUp = false
let stateTimer: NodeJS.Timeout | null = null
/** Analyses yt-dlp en cours, avec l'écran qui les a demandées. */
const analyses = new Map<AbortController, AnalyzeScope>()

// Services (initialisés au ready).
let logger: Logger
let binaries: BinaryManager
let db: DownloadsDB
let ytdlp: YtDlp
let queue: DownloadQueue
let settings: Settings
let ffmpeg: FFmpeg
let mediaEditor: MediaEditor
let tray: AppTray
let windowState: WindowStateStore
let notifier: CompletionNotifier
let taskbar: TaskbarProgress

/** Message lisible d'une exception, pour le journal. */
function msg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

// Une exception non rattrapée dans le process principal affichait la boîte
// d'erreur brute d'Electron, sans rien laisser dans le journal. On la trace ;
// l'app reste ouverte (les téléchargements en cours valent mieux qu'un arrêt).
process.on('uncaughtException', (e) => {
  logger?.error('app', `exception non rattrapée : ${e?.stack ?? msg(e)}`)
})
process.on('unhandledRejection', (raison) => {
  logger?.error(
    'app',
    `promesse rejetée sans gestionnaire : ${raison instanceof Error ? (raison.stack ?? raison.message) : String(raison)}`
  )
})

function send(channel: string, payload: unknown): void {
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
    mainWindow.webContents.send(channel, payload)
  }
}

/** Ramène la fenêtre au premier plan (depuis la zone de notification, une notification…). */
function showWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    if (app.isReady() && windowState) createWindow()
    return
  }
  if (mainWindow.isMinimized()) mainWindow.restore()
  if (!mainWindow.isVisible()) mainWindow.show()
  mainWindow.focus()
}

/** Valide un deep-link et le pousse au renderer (ou le met en attente). */
function forwardDeepLink(raw: string | null): void {
  const url = parseDeepLink(raw)
  if (!url) return
  if (mainWindow && !mainWindow.isDestroyed()) {
    // Page encore en chargement (démarrage à froid) : l'événement partirait
    // avant que le renderer n'écoute et le lien serait perdu. On le garde, le
    // renderer le récupère au montage via CONSUME_DEEP_LINK. (Et on n'affiche
    // pas la fenêtre avant son premier rendu : `ready-to-show` s'en charge.)
    if (mainWindow.webContents.isLoading()) {
      pendingDeepLink = url
    } else {
      showWindow()
      send(IpcEvents.DEEP_LINK, url)
    }
  } else {
    pendingDeepLink = url
  }
}

/** Dossier de sortie effectif — même règle que `DownloadQueue.downloadDir`. */
function downloadDir(): string {
  return settings.get('downloadDir') ?? join(app.getPath('downloads'), 'Downloady')
}

/** Ouvre le dossier de sortie dans l'explorateur. '' si OK, sinon un message. */
async function openDownloadDir(): Promise<string> {
  try {
    const dir = downloadDir()
    // Avant le premier téléchargement, le dossier par défaut n'existe pas encore.
    mkdirSync(dir, { recursive: true })
    return await shell.openPath(dir)
  } catch (e) {
    logger?.warn('ipc', `ouverture du dossier de sortie impossible : ${msg(e)}`)
    return `Impossible d'ouvrir le dossier : ${msg(e)}`
  }
}

/** Couleur de fond cohérente avec le thème persistant : pas de flash au lancement. */
function themeBackground(): string {
  const theme = settings.get('theme')
  const sombre = theme === 'dark' || (theme === 'system' && nativeTheme.shouldUseDarkColors)
  return sombre ? BACKGROUND.dark : BACKGROUND.light
}

/** L'URL est-elle la page de l'application elle-même ? */
function isAppUrl(url: string): boolean {
  try {
    const u = new URL(url)
    const dev = is.dev ? process.env['ELECTRON_RENDERER_URL'] : undefined
    if (dev) return u.origin === new URL(dev).origin
    // Comparaison après décodage et sans la casse : Chromium et Node n'encodent
    // pas forcément de la même façon un chemin Windows (espaces, accents).
    const chemin = (p: string): string => decodeURIComponent(p).toLowerCase()
    return (
      u.protocol === 'file:' && chemin(u.pathname) === chemin(pathToFileURL(RENDERER_FILE).pathname)
    )
  } catch {
    return false
  }
}

/** Mémorise la géométrie « normale » (hors agrandissement) et l'état agrandi. */
function persistWindowState(): void {
  if (stateTimer) clearTimeout(stateTimer)
  stateTimer = null
  if (!mainWindow || mainWindow.isDestroyed() || !windowState) return
  const b = mainWindow.getNormalBounds()
  windowState.save({
    x: b.x,
    y: b.y,
    width: b.width,
    height: b.height,
    maximized: mainWindow.isMaximized()
  })
}

function scheduleWindowStateSave(): void {
  // Un redimensionnement émet des dizaines d'événements : une seule écriture.
  if (stateTimer) clearTimeout(stateTimer)
  stateTimer = setTimeout(persistWindowState, 600)
}

/** Nombre de lignes dont le travail serait interrompu par la fermeture. */
function activeJobCount(): number {
  try {
    return db.all().filter((d) => d.status === 'downloading' || d.status === 'processing').length
  } catch {
    return 0
  }
}

/** Demande confirmation s'il reste du travail en cours. Vrai = on peut quitter. */
function confirmQuit(): boolean {
  const n = activeJobCount()
  if (n === 0) return true
  const en = settings.get('language') === 'en'
  const options: Electron.MessageBoxSyncOptions = {
    type: 'question',
    buttons: en ? ['Quit', 'Cancel'] : ['Quitter', 'Annuler'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
    title: 'Downloady',
    message: en
      ? `${n} download(s) still in progress.`
      : `${n} téléchargement(s) encore en cours.`,
    detail: en
      ? 'Downloads will resume next time. Conversions and trims in progress will be lost.'
      : 'Les téléchargements reprendront au prochain lancement. Les conversions et découpes en cours seront perdues.'
  }
  const choix =
    mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()
      ? dialog.showMessageBoxSync(mainWindow, options)
      : dialog.showMessageBoxSync(options)
  return choix === 0
}

/** Quitte réellement (menu de la zone de notification), après confirmation. */
function requestQuit(): void {
  if (!confirmQuit()) return
  quitting = true
  app.quit()
}

/** Aligne l'icône de la zone de notification sur le réglage courant. */
function syncTray(): void {
  if (settings.get('minimizeToTray')) {
    tray.enable(settings.get('language'))
  } else {
    tray.disable()
    // Réglage coupé pendant que la fenêtre est masquée : sans icône, elle
    // deviendrait irrécupérable.
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) mainWindow.show()
  }
}

/**
 * Permissions de la session principale : refusées par défaut.
 *
 * POURQUOI : Electron accorde tout (micro, caméra, géolocalisation…) à la page
 * chargée. L'UI n'a besoin que du presse-papiers et du plein écran du lecteur ;
 * le reste n'a aucune raison d'être accessible si le renderer est compromis.
 */
function lockDownDefaultSession(): void {
  const autorisees = new Set(['clipboard-read', 'clipboard-sanitized-write', 'fullscreen'])
  const estLaFenetre = (wc: Electron.WebContents | null): boolean =>
    wc !== null && !!mainWindow && !mainWindow.isDestroyed() && wc === mainWindow.webContents
  session.defaultSession.setPermissionRequestHandler((wc, permission, callback) => {
    const ok = estLaFenetre(wc) && autorisees.has(permission)
    if (!ok) logger.info('app', `permission refusée : ${permission}`)
    callback(ok)
  })
  session.defaultSession.setPermissionCheckHandler(
    (wc, permission) => estLaFenetre(wc) && autorisees.has(permission)
  )
}

function createWindow(): void {
  const etat = windowState.load(screen.getAllDisplays().map((d) => d.workArea))
  const win = new BrowserWindow({
    x: etat.x,
    y: etat.y,
    width: etat.width,
    height: etat.height,
    minWidth: WINDOW_DEFAULTS.minWidth,
    minHeight: WINDOW_DEFAULTS.minHeight,
    show: false,
    frame: false,
    backgroundColor: themeBackground(),
    icon: ICON_PATH,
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
  mainWindow = win

  win.on('ready-to-show', () => {
    // Tests automatisés : la fenêtre reste masquée (pilotée par DevTools), pour
    // ne pas surgir sur le bureau ni recevoir de vrais clics en plein scénario.
    if (process.env['DOWNLOADY_HIDDEN'] === '1') return
    if (etat.maximized) win.maximize()
    win.show()
  })

  // Le bouton « agrandir » de la barre de titre maison doit refléter l'état
  // réel, y compris après un double-clic ou un Win+Flèche.
  win.on('maximize', () => {
    send(IpcEvents.WINDOW_MAXIMIZED, true)
    scheduleWindowStateSave()
  })
  win.on('unmaximize', () => {
    send(IpcEvents.WINDOW_MAXIMIZED, false)
    scheduleWindowStateSave()
  })
  win.on('resize', scheduleWindowStateSave)
  win.on('move', scheduleWindowStateSave)

  win.on('close', (e) => {
    persistWindowState()
    if (quitting) return
    // Réglage « réduire dans la zone de notification » : on masque, les
    // téléchargements continuent. Sans icône active, on ne masque jamais
    // (la fenêtre serait perdue).
    if (settings.get('minimizeToTray') && tray.active) {
      e.preventDefault()
      win.hide()
      return
    }
    // Fermer la fenêtre quitte l'app : on prévient s'il reste du travail.
    if (confirmQuit()) quitting = true
    else e.preventDefault()
  })

  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null
  })

  // Seules les adresses web partent vers le navigateur du système :
  // `shell.openExternal` exécute aussi les schémas file:, ms-msdt:, etc.
  win.webContents.setWindowOpenHandler(({ url }) => {
    const cible = asHttpUrl(url)
    if (cible) shell.openExternal(cible)
    return { action: 'deny' }
  })

  // La fenêtre principale ne quitte jamais la page de l'app : un lien ou un
  // fichier glissé-déposé chargerait sinon un contenu arbitraire dans une
  // fenêtre qui dispose du preload (et donc de toute l'API `downloady`).
  win.webContents.on('will-navigate', (e, url) => {
    if (isAppUrl(url)) return
    e.preventDefault()
    logger.warn('app', `navigation refusée dans la fenêtre principale : ${url.slice(0, 200)}`)
  })
  win.webContents.on('will-attach-webview', (e) => e.preventDefault())

  win.webContents.on('render-process-gone', (_e, details) => {
    logger.error('app', `le renderer s'est arrêté : ${details.reason} (code ${details.exitCode})`)
  })

  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    win.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    win.loadFile(RENDERER_FILE)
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
  logger.warn('ipc', `ouverture refusée (chemin absent de la base) : ${path.slice(0, 500)}`)
  return null
}

/** Identifiant validé, ou erreur renvoyée au renderer (handlers qui rendent une valeur). */
function idOuErreur(v: unknown): string {
  const id = asId(v)
  if (!id) throw new Error('Identifiant invalide')
  return id
}

/** URL http(s) validée, ou erreur renvoyée au renderer. */
function urlOuErreur(v: unknown): string {
  const url = asHttpUrl(v)
  if (!url) throw new Error('URL invalide : seules les adresses http(s) sont acceptées')
  return url
}

/** Lance une analyse que le bouton « Annuler » peut interrompre pour de bon. */
async function annulable<T>(
  portee: AnalyzeScope,
  travail: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  const controle = new AbortController()
  analyses.set(controle, portee)
  try {
    return await travail(controle.signal)
  } finally {
    analyses.delete(controle)
  }
}

/** Sans portée : toutes. L'accueil et le panneau « En masse » vivent en même temps. */
function annulerAnalyses(portee?: AnalyzeScope): void {
  for (const [controle, p] of analyses) if (!portee || p === portee) controle.abort()
}

/** La portée vient du renderer : tout ce qui n'est pas « bulk » reste celle de l'accueil. */
function asScope(v: unknown): AnalyzeScope {
  return v === 'bulk' ? 'bulk' : 'home'
}

/** Une ligne a quitté la base sans émettre de mise à jour : on arrête de la suivre. */
function oublier(id: string): void {
  taskbar.remove(id)
  notifier.forget(id)
}

function registerHandlers(): void {
  // V2 : AUCUN argument venu du renderer n'est utilisé sans validation de type
  // (voir services/ipcValidation.ts). Les annotations TypeScript ne protègent
  // de rien à l'exécution.

  // ── Fenêtre / système ──
  ipcMain.handle(IpcChannels.GET_APP_VERSION, () => app.getVersion())
  ipcMain.handle(IpcChannels.MINIMIZE, () => mainWindow?.minimize())
  ipcMain.handle(IpcChannels.MAXIMIZE, () => {
    if (!mainWindow) return
    mainWindow.isMaximized() ? mainWindow.unmaximize() : mainWindow.maximize()
  })
  ipcMain.handle(IpcChannels.CLOSE, () => mainWindow?.close())
  ipcMain.handle(IpcChannels.WINDOW_IS_MAXIMIZED, () => mainWindow?.isMaximized() ?? false)
  ipcMain.handle(IpcChannels.PICK_DIRECTORY, async () => {
    const options: Electron.OpenDialogOptions = { properties: ['openDirectory', 'createDirectory'] }
    // Rattachée à la fenêtre : la boîte ne peut plus passer derrière l'app.
    const res =
      mainWindow && !mainWindow.isDestroyed()
        ? await dialog.showOpenDialog(mainWindow, options)
        : await dialog.showOpenDialog(options)
    return res.canceled ? null : (res.filePaths[0] ?? null)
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
  ipcMain.handle(IpcChannels.OPEN_EXTERNAL, (_e, url: unknown) => {
    // URL réellement analysée (et non un simple préfixe) et de longueur bornée.
    const cible = asHttpUrl(url)
    if (cible) shell.openExternal(cible)
  })
  // Journal : c'est là que se lisent les arguments yt-dlp/ffmpeg et leur stderr.
  ipcMain.handle(IpcChannels.OPEN_LOGS, () => shell.openPath(logger.directory))
  ipcMain.handle(IpcChannels.OPEN_DOWNLOAD_DIR, () => openDownloadDir())
  // Lu ici parce que le renderer est en bac à sable ; borné pour qu'un
  // presse-papiers de plusieurs Mo ne transite pas par l'IPC.
  ipcMain.handle(IpcChannels.CLIPBOARD_READ_TEXT, () => {
    try {
      return clipboard.readText().slice(0, CLIPBOARD_MAX_CHARS)
    } catch {
      return ''
    }
  })

  // ── Binaires ──
  ipcMain.handle(IpcChannels.BIN_STATUS, () => binaries.status())
  // Sans lancer aucun binaire : `status` exécute `yt-dlp --version`, ce qui
  // retenait l'écran de démarrage 2 s, et bien plus si l'antivirus s'en mêle.
  ipcMain.handle(
    IpcChannels.BIN_READY,
    () => binaries.hasYtdlp() && binaries.hasFfmpeg() && binaries.hasFfprobe()
  )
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
  ipcMain.handle(IpcChannels.SETTINGS_SET, (_e, patch: unknown) => {
    if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) {
      return settings.getAll()
    }
    const res = settings.set(patch as Partial<SettingsData>)
    // « minimizeToTray » et la langue du menu se changent à chaud.
    syncTray()
    return res
  })

  // ── Extraction ──
  ipcMain.handle(IpcChannels.ANALYZE_URL, (_e, url: unknown) =>
    annulable('home', (signal) => ytdlp.analyze(urlOuErreur(url), { signal }))
  )
  ipcMain.handle(IpcChannels.ANALYZE_BULK, (_e, urls: unknown) =>
    annulable('bulk', async (signal) => {
      const liste = asUrlList(urls)
      if (!liste) throw new Error('Liste d’URL invalide')
      return ytdlp.analyzeMany(liste, undefined, { signal })
    })
  )
  ipcMain.handle(IpcChannels.EXPAND_PLAYLIST, (_e, url: unknown, scope: unknown) =>
    annulable(asScope(scope), (signal) => ytdlp.expandPlaylist(urlOuErreur(url), { signal }))
  )
  ipcMain.handle(IpcChannels.ANALYZE_CANCEL, (_e, scope: unknown) =>
    annulerAnalyses(scope === undefined ? undefined : asScope(scope))
  )

  // ── Téléchargements ──
  ipcMain.handle(IpcChannels.DOWNLOAD_START, (_e, raw: unknown) => {
    const req = asDownloadRequest(raw)
    if (!req) throw new Error('Requête de téléchargement invalide')
    return queue.add(req)
  })
  ipcMain.handle(IpcChannels.DOWNLOAD_PAUSE, (_e, raw: unknown) => {
    const id = asId(raw)
    if (id) queue.pause(id)
  })
  ipcMain.handle(IpcChannels.DOWNLOAD_RESUME, (_e, raw: unknown) => {
    const id = asId(raw)
    if (id) queue.resume(id)
  })
  const supprimerLigne = async (_e: unknown, raw: unknown): Promise<void> => {
    const id = asId(raw)
    if (!id) return
    await queue.cancel(id)
    oublier(id)
  }
  ipcMain.handle(IpcChannels.DOWNLOAD_CANCEL, supprimerLigne)
  ipcMain.handle(IpcChannels.DOWNLOAD_REMOVE, supprimerLigne)
  ipcMain.handle(IpcChannels.DOWNLOAD_RETRY, (_e, raw: unknown) => {
    const id = asId(raw)
    if (id) queue.retry(id)
  })
  ipcMain.handle(IpcChannels.DOWNLOADS_LIST, () => queue.list())
  ipcMain.handle(IpcChannels.DOWNLOADS_CLEAR_COMPLETED, () => queue.clearCompleted())
  ipcMain.handle(IpcChannels.DOWNLOADS_PAUSE_ALL, () => queue.pauseAll())
  ipcMain.handle(IpcChannels.DOWNLOADS_RESUME_ALL, () => queue.resumeAll())
  ipcMain.handle(IpcChannels.DOWNLOADS_RETRY_FAILED, () => queue.retryFailed())

  // ── Deep-link & mises à jour ──
  ipcMain.handle(IpcChannels.CONSUME_DEEP_LINK, () => {
    const url = pendingDeepLink
    pendingDeepLink = null
    return url
  })
  ipcMain.handle(IpcChannels.UPDATE_CHECK, () => updater.check())
  ipcMain.handle(IpcChannels.UPDATE_DOWNLOAD, () => updater.download())
  ipcMain.handle(IpcChannels.UPDATE_INSTALL, () => {
    // L'installation ferme les fenêtres : sans ce drapeau, « réduire dans la
    // zone de notification » retiendrait la fenêtre et bloquerait la mise à
    // jour. (En dev, `install` ne fait rien : on ne lève donc pas le drapeau.)
    if (!is.dev) quitting = true
    return updater.install()
  })

  // ── Édition média ──
  ipcMain.handle(IpcChannels.MEDIA_CONVERT_MP3, (_e, id: unknown) =>
    mediaEditor.convertToMp3(idOuErreur(id))
  )
  ipcMain.handle(IpcChannels.MEDIA_CONVERT, (_e, id: unknown, target: unknown) => {
    const cible = asConvertTarget(target)
    if (!cible) throw new Error('Format de conversion non pris en charge')
    return mediaEditor.convert(idOuErreur(id), cible)
  })
  ipcMain.handle(IpcChannels.MEDIA_TRIM, (_e, id: unknown, opts: unknown) => {
    const decoupe = asTrimRequest(opts)
    if (!decoupe) throw new Error('Paramètres de découpe invalides')
    return mediaEditor.trim(idOuErreur(id), decoupe)
  })
  ipcMain.handle(IpcChannels.MEDIA_COMPRESS, (_e, id: unknown, target: unknown) => {
    const taille = asCompressTarget(target)
    if (taille === null) throw new Error('Taille visée invalide')
    return mediaEditor.compress(idOuErreur(id), taille)
  })
  ipcMain.handle(IpcChannels.MEDIA_ADD_FILE, async () => {
    const options: Electron.OpenDialogOptions = {
      properties: ['openFile'],
      filters: [
        { name: 'Vidéo', extensions: ['mp4', 'mkv', 'mov', 'webm', 'avi', 'm4v', 'ts', 'flv', 'wmv'] }
      ]
    }
    const res =
      mainWindow && !mainWindow.isDestroyed()
        ? await dialog.showOpenDialog(mainWindow, options)
        : await dialog.showOpenDialog(options)
    const chemin = res.canceled ? null : res.filePaths[0]
    return chemin ? mediaEditor.addFile(chemin) : null
  })
  ipcMain.handle(IpcChannels.MEDIA_PROBE, (_e, raw: unknown) => {
    const id = asId(raw)
    return id ? mediaEditor.probe(id) : null
  })
  ipcMain.handle(IpcChannels.MEDIA_DELETE, async (_e, raw: unknown) => {
    const id = idOuErreur(raw)
    const item = db.get(id)
    if (!item) return
    // Conversion/découpe encore en cours : on arrête ffmpeg, sinon il
    // terminerait un fichier que plus aucune ligne ne référence.
    if (item.status === 'processing') ffmpeg.kill(id)
    // Même garde que pour l'ouverture : on ne met à la corbeille qu'un fichier
    // que la base connaît. Corbeille et non suppression : l'erreur de clic
    // reste rattrapable.
    const fichier = item.filePath ? cheminOuvrable(item.filePath) : null
    if (fichier && existsSync(fichier)) {
      try {
        await shell.trashItem(fichier)
        logger.info('ipc', `fichier envoyé à la corbeille : ${fichier}`)
      } catch (e) {
        // Fichier disparu entre-temps : rien à faire. Toujours là (ouvert dans
        // un lecteur, par exemple) : on garde la ligne et on le dit.
        if (existsSync(fichier)) {
          logger.warn('ipc', `mise à la corbeille impossible : ${fichier} (${msg(e)})`)
          throw new Error('Impossible d’envoyer le fichier à la corbeille (est-il ouvert ailleurs ?)')
        }
      }
    }
    // `cancel` arrête le job éventuel, nettoie ses résidus (.part) et retire la
    // ligne ; sur une ligne terminée il se réduit à la suppression en base.
    await queue.cancel(id)
    oublier(id)
  })
}

// ── Instance unique + protocole downloady:// ──
// `exit` et non `quit` : après `quit`, `whenReady` se résout quand même. Chaque
// double-clic faisait alors démarrer une app complète le temps de se fermer, sur
// la même base et les mêmes binaires (réconciliation, file, mise à jour de yt-dlp).
const isPrimaryInstance = app.requestSingleInstanceLock()
if (!isPrimaryInstance) app.exit(0)

app.on('second-instance', (_e, argv) => {
  // Relancer l'app alors qu'elle est masquée dans la zone de notification doit
  // la faire réapparaître, même sans lien à traiter.
  showWindow()
  forwardDeepLink(findProtocolArg(argv))
})

// macOS : deep-link via open-url.
app.on('open-url', (e, url) => {
  e.preventDefault()
  forwardDeepLink(url)
})

app.whenReady().then(() => {
  if (!isPrimaryInstance) return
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

  windowState = new WindowStateStore(
    join(app.getPath('userData'), 'window-state.json'),
    WINDOW_DEFAULTS
  )
  taskbar = new TaskbarProgress((fraction, mode) => {
    if (!mainWindow || mainWindow.isDestroyed()) return
    if (mode === 'none') mainWindow.setProgressBar(-1)
    // Valeur > 1 : c'est ainsi que Windows affiche une barre indéterminée.
    else if (mode === 'indeterminate') mainWindow.setProgressBar(2, { mode: 'indeterminate' })
    else mainWindow.setProgressBar(Math.max(0, Math.min(1, fraction)), { mode: 'normal' })
  })
  notifier = new CompletionNotifier({
    enabled: () => settings.get('notifyOnComplete'),
    language: () => settings.get('language'),
    windowFocused: () =>
      !!mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && mainWindow.isFocused(),
    onClick: showWindow,
    onError: (m) => logger.warn('app', `notification impossible : ${m}`)
  })
  // Les lignes déjà en base (terminées lors d'une session précédente) ne
  // doivent déclencher aucune notification au démarrage.
  notifier.seed(db.all())
  tray = new AppTray(
    ICON_PATH,
    {
      show: showWindow,
      pauseAll: () => queue.pauseAll(),
      resumeAll: () => queue.resumeAll(),
      openDownloadDir: () => void openDownloadDir(),
      quit: requestQuit
    },
    (m) => logger.warn('app', `zone de notification indisponible : ${m}`)
  )

  ytdlp = new YtDlp(binaries, settings, logger)
  queue = new DownloadQueue(
    ytdlp,
    db,
    settings,
    {
      onProgress: (p) => {
        send(IpcEvents.DOWNLOAD_PROGRESS, p)
        taskbar.onProgress(p)
      },
      onUpdated: (item) => {
        send(IpcEvents.DOWNLOAD_UPDATED, item)
        taskbar.onUpdated(item)
        notifier.track(item)
      }
    },
    logger
  )
  ffmpeg = new FFmpeg(binaries, logger)
  mediaEditor = new MediaEditor(
    db,
    ffmpeg,
    binaries,
    (item) => {
      send(IpcEvents.DOWNLOAD_UPDATED, item)
      taskbar.onUpdated(item)
      notifier.track(item)
    },
    logger
  )
  updater = new Updater((s) => send(IpcEvents.UPDATE_STATE, s), logger)

  lockDownDefaultSession()
  registerHandlers()
  createWindow()
  syncTray()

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

/**
 * Arrêt propre. Chaque étape est isolée : une exception dans l'une (service
 * jamais initialisé parce que l'app quitte avant `ready`, process déjà mort…)
 * ne doit pas empêcher les suivantes — en particulier la fermeture de la base
 * et la purge des cookies.
 */
function cleanup(): void {
  if (cleanedUp) return
  cleanedUp = true
  const etape = (nom: string, fn: () => void): void => {
    try {
      fn()
    } catch (e) {
      logger?.warn('app', `arrêt — ${nom} : ${msg(e)}`)
    }
  }
  etape('géométrie de la fenêtre', persistWindowState)
  etape('notifications', () => notifier?.dispose())
  // D'abord les process enfants (ils tiennent des fichiers et écrivent encore
  // en base via leurs rappels), ensuite seulement la base.
  etape('analyses', () => annulerAnalyses())
  etape('file de téléchargements', () => queue?.killAll())
  etape('ffmpeg', () => ffmpeg?.killAll())
  etape('barre des tâches', () => taskbar?.reset())
  etape('zone de notification', () => tray?.disable())
  etape('base', () => db?.close())
  // Purge les cookies de session temporaires (confidentialité). Non bloquant,
  // mais des cookies laissés sur le disque méritent une trace.
  etape('purge des cookies temporaires', () =>
    rmSync(join(app.getPath('userData'), 'tmp'), { recursive: true, force: true })
  )
  logger?.info('app', 'arrêt de Downloady')
}

app.on('before-quit', () => {
  // À partir d'ici la fermeture de la fenêtre ne doit plus être interceptée.
  quitting = true
  cleanup()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
