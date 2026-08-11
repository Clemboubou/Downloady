import { basename, dirname, extname, join } from 'path'
import { existsSync, readdirSync, statSync, unlinkSync } from 'fs'
import { app } from 'electron'
import { randomUUID } from 'crypto'
import type { YtDlp, RunningDownload } from './YtDlp'
import type { DownloadsDB } from './DownloadsDB'
import type { Settings } from './Settings'
import type { Logger } from './Logger'
import type { DownloadItem, DownloadProgress, DownloadRequest, DownloadStatus } from '../../shared/ipc'
import type { ActionType, VideoContainer } from '../../shared/formats'
import { expectedExt, mergeFormatFor } from '../../shared/formats'
import { classifyError, isRetriable, userMessage } from './errors'

interface QueueCallbacks {
  onProgress: (p: DownloadProgress) => void
  onUpdated: (item: DownloadItem) => void
}

interface JobRuntime {
  clientIndex: number
  autoRetryCount: number
  retryTimer?: NodeJS.Timeout
  cookieFile?: string | null
  userAgent?: string | null
  /** Dernier pourcentage affiché : la barre ne doit jamais reculer (J8). */
  lastPercent: number
  /** Flux déjà terminés (vidéo, puis audio en mode fusion). */
  finishedStreams: number
  /** Flux attendus pour ce job : 2 si yt-dlp doit fusionner, sinon 1. */
  expectedStreams: number
  /** Noms de fichiers visés par yt-dlp : préfixes des résidus à nettoyer. */
  tempPaths: Set<string>
}

/** Runtime neuf (un job qui démarre n'hérite d'aucune progression). */
function newRuntime(partial: Partial<JobRuntime> = {}): JobRuntime {
  return {
    clientIndex: 0,
    autoRetryCount: 0,
    cookieFile: null,
    userAgent: null,
    lastPercent: 0,
    finishedStreams: 0,
    expectedStreams: 1,
    tempPaths: new Set(),
    ...partial
  }
}

/**
 * File de téléchargements : limiteur de concurrence maison, un child yt-dlp par
 * job, fallback client YouTube et auto-retry (avec exclusions cancel/pause).
 */
export class DownloadQueue {
  private active = new Map<string, RunningDownload>()
  private runtime = new Map<string, JobRuntime>()
  private lastPersist = new Map<string, number>()

  constructor(
    private readonly ytdlp: YtDlp,
    private readonly db: DownloadsDB,
    private readonly settings: Settings,
    private readonly cb: QueueCallbacks,
    private readonly logger?: Logger
  ) {}

  /** Profil de sortie courant (défaut : compatible montage). */
  private get profile(): 'compatible' | 'max' {
    return this.settings.get('mediaProfile') === 'max' ? 'max' : 'compatible'
  }

  /** Conteneur vidéo demandé dans les réglages (ignoré en profil « max »). */
  private get videoContainer(): VideoContainer {
    return this.settings.get('videoContainer') === 'mkv' ? 'mkv' : 'mp4'
  }

  private get concurrency(): number {
    return this.settings.get('concurrency')
  }

  private get downloadDir(): string {
    return this.settings.get('downloadDir') ?? join(app.getPath('downloads'), 'Downloady')
  }

  /** Relance la file au démarrage (après réconciliation des lignes interrompues). */
  kickstart(): void {
    this.tick()
  }

  add(req: DownloadRequest): DownloadItem {
    const item: DownloadItem = {
      id: randomUUID().slice(0, 12),
      url: req.url,
      title: req.title,
      thumbnail: req.thumbnail,
      ext: req.ext,
      formatSelector: req.formatSelector,
      actionType: req.actionType,
      subtitleLang: req.subtitleLang,
      status: 'pending',
      progress: 0,
      downloadedBytes: 0,
      totalBytes: null,
      speed: null,
      eta: null,
      filePath: null,
      errorMessage: null,
      createdAt: Date.now()
    }
    this.db.insert(item)
    this.runtime.set(
      item.id,
      newRuntime({ cookieFile: req.cookieFile ?? null, userAgent: req.userAgent ?? null })
    )
    this.cb.onUpdated(item)
    this.tick()
    return item
  }

  pause(id: string): void {
    this.clearRetryTimer(id)
    const running = this.active.get(id)
    if (running) {
      running.kill()
      this.active.delete(id)
    }
    this.db.setStatus(id, 'paused')
    this.emitUpdated(id)
    this.tick()
  }

  resume(id: string): void {
    const item = this.db.get(id)
    if (!item || item.status === 'downloading') return
    this.db.setStatus(id, 'pending')
    this.emitUpdated(id)
    this.tick()
  }

  retry(id: string): void {
    if (!this.db.get(id)) return
    this.clearRetryTimer(id)
    // Retry manuel : budget d'auto-retry et client réinitialisés, mais on PRÉSERVE
    // les cookies + User-Agent de la session navigateur (contexte anti-blocage).
    const prev = this.runtime.get(id)
    this.runtime.set(
      id,
      newRuntime({
        cookieFile: prev?.cookieFile ?? null,
        userAgent: prev?.userAgent ?? null,
        tempPaths: prev?.tempPaths ?? new Set()
      })
    )
    this.db.setStatus(id, 'pending', null)
    this.emitUpdated(id)
    this.tick()
  }

  async cancel(id: string): Promise<void> {
    this.clearRetryTimer(id)
    const rt = this.runtime.get(id)
    const running = this.active.get(id)
    if (running) {
      running.kill()
      this.active.delete(id)
      // Attendre la mort EFFECTIVE : tant que le process vit, il tient ses
      // fichiers ouverts, l'unlink échouerait (verrou Windows) et les résidus
      // resteraient définitivement sur le disque. Le délai borne l'attente : un
      // process récalcitrant ne doit pas figer l'annulation côté interface.
      await Promise.race([
        running.closed,
        new Promise<void>((resolve) => setTimeout(resolve, 5000))
      ])
    }
    if (rt) {
      this.cleanupResidues(rt.tempPaths)
      this.releaseCookies(rt)
    }
    this.runtime.delete(id)
    this.db.remove(id)
    this.tick()
  }

  /**
   * Supprime les fichiers intermédiaires d'un job annulé : .part, .ytdl et
   * fragments .fNNN. Le fichier final, lui, n'est jamais touché.
   *
   * POURQUOI ce filtrage par préfixe : yt-dlp nomme ses résidus à partir du
   * fichier visé (« Titre [id].f137.mp4.part »). On ne touche donc qu'aux
   * fichiers de CE job, jamais à ceux d'un téléchargement encore en cours.
   */
  private cleanupResidues(tempPaths: Iterable<string>): void {
    for (const cible of tempPaths) {
      const dir = dirname(cible)
      const prefixe = basename(cible).replace(/\.[^.]+$/, '')
      let fichiers: string[]
      try {
        fichiers = readdirSync(dir)
      } catch {
        continue
      }
      for (const nom of fichiers) {
        if (!nom.startsWith(prefixe)) continue
        if (!/\.(part|ytdl)$/i.test(nom) && !/\.f\d+\./i.test(nom)) continue
        const chemin = join(dir, nom)
        try {
          unlinkSync(chemin)
          this.logger?.info('file', `résidu supprimé après annulation : ${chemin}`)
        } catch (e) {
          this.logger?.warn(
            'file',
            `résidu non supprimé : ${chemin} (${e instanceof Error ? e.message : 'inconnu'})`
          )
        }
      }
    }
  }

  /**
   * Efface le cookies.txt de session dès que le job n'en a plus besoin.
   * POURQUOI : il n'était purgé qu'à l'arrêt propre de l'app — donc jamais
   * après un crash, alors qu'il contient des jetons de session en clair.
   */
  private releaseCookies(rt: JobRuntime): void {
    if (!rt.cookieFile) return
    try {
      unlinkSync(rt.cookieFile)
    } catch {
      /* déjà supprimé */
    }
    rt.cookieFile = null
  }

  clearCompleted(): void {
    this.db.clearCompleted()
  }

  list(): DownloadItem[] {
    return this.db.all()
  }

  private tick(): void {
    if (this.active.size >= this.concurrency) return
    const pending = this.db.all().filter((d) => d.status === 'pending')
    for (const item of pending) {
      if (this.active.size >= this.concurrency) break
      if (this.active.has(item.id)) continue
      this.startJob(item)
    }
  }

  private startJob(item: DownloadItem): void {
    const rt = this.runtime.get(item.id) ?? newRuntime()
    this.runtime.set(item.id, rt)

    const outputTemplate = join(this.downloadDir, this.settings.get('filenameTemplate'))
    const action = (item.actionType as ActionType) ?? 'video'
    // 'progressive' (capture navigateur) ne déclenchait aucun conteneur : le flux
    // natif sortait tel quel. Seul l'audio n'est pas fusionné (--audio-format décide).
    const mergeFormat = mergeFormatFor(action, this.profile, this.videoContainer)

    // Une fusion télécharge DEUX flux à la suite : sans pondération, la barre
    // repart de zéro au second et fait donc deux fois le trajet.
    rt.expectedStreams = mergeFormat && item.formatSelector.includes('+') ? 2 : 1
    rt.lastPercent = 0
    rt.finishedStreams = 0

    this.db.setStatus(item.id, 'downloading')
    this.emitUpdated(item.id)

    let finalPath: string | null = null

    const running = this.ytdlp.start(
      {
        url: item.url,
        formatSelector: item.formatSelector,
        outputTemplate,
        mergeFormat,
        audioOnly: action === 'audio',
        subtitleLang: item.subtitleLang,
        clientIndex: rt.clientIndex,
        cookieFile: rt.cookieFile,
        userAgent: rt.userAgent
      },
      {
        onProgress: (p) => {
          const total = p.totalBytes
          // Taille inconnue : on garde le DERNIER pourcentage connu du job. Le
          // repli sur item.progress référençait le snapshot de création (0), un
          // flux sans total_bytes restait donc bloqué à 0 %.
          const fraction = total && total > 0 ? Math.min(1, p.downloadedBytes / total) : null
          const flux = Math.max(rt.expectedStreams, rt.finishedStreams + 1)
          const brut =
            fraction === null ? rt.lastPercent : ((rt.finishedStreams + fraction) / flux) * 100
          const percent = Math.min(100, Math.max(rt.lastPercent, brut))
          rt.lastPercent = percent
          if (p.status === 'finished') rt.finishedStreams += 1
          // 'processing' seulement quand TOUS les flux sont arrivés : yt-dlp
          // émet 'finished' à la fin de chacun, le statut clignotait.
          const status: DownloadStatus =
            p.status === 'finished' && rt.finishedStreams >= rt.expectedStreams
              ? 'processing'
              : 'downloading'
          const prog: DownloadProgress = {
            id: item.id,
            status,
            progress: percent,
            downloadedBytes: p.downloadedBytes,
            totalBytes: total,
            speed: p.speed,
            eta: p.eta
          }
          this.cb.onProgress(prog)
          this.persistThrottled(item.id, prog)
        },
        onFilePath: (path) => {
          finalPath = path
        },
        onTempPath: (path) => {
          rt.tempPaths.add(path)
        },
        onDone: () => {
          this.active.delete(item.id)
          // Le job est fini (succès ou fichier invalide) : plus besoin des cookies.
          this.releaseCookies(rt)
          // Un code de sortie 0 ne prouve rien : on vérifie le fichier livré
          // avant de dire à l'utilisateur que c'est terminé.
          const chemin = finalPath ?? ''
          const probleme = this.validateOutput(chemin, action)
          if (probleme) {
            // Même traitement qu'une vraie erreur : un fichier absent ou vide
            // mérite le repli sur un autre client YouTube et l'auto-retry, pas
            // un échec sec.
            this.logger?.error('file', `${item.title} — ${probleme}`)
            this.handleError(item.id, probleme)
            return
          }
          this.db.setCompleted(item.id, chemin)
          this.logger?.info('file', `${item.title} — fichier livré : ${chemin}`)
          this.emitUpdated(item.id)
          this.tick()
        },
        onWarning: (message) => this.logger?.warn('file', `${item.title}\n${message}`),
        onError: (message) => this.handleError(item.id, message)
      }
    )
    this.active.set(item.id, running)
  }

  /**
   * Vérifie le fichier réellement produit. Renvoie un message d'erreur, ou null
   * si tout va bien. POURQUOI : yt-dlp peut sortir en code 0 sans rien livrer
   * d'exploitable (post-traitement raté, fragment vide, résidu .part).
   */
  private validateOutput(path: string, action: ActionType): string | null {
    if (!path) return 'Aucun fichier produit : yt-dlp n’a renvoyé aucun chemin.'
    if (/\.(part|ytdl)$/i.test(path)) return `Téléchargement incomplet (résidu ${extname(path)}).`
    if (!existsSync(path)) return `Fichier introuvable après téléchargement : ${path}`
    let size = 0
    try {
      size = statSync(path).size
    } catch {
      return `Fichier illisible : ${path}`
    }
    if (size === 0) return `Fichier vide (0 octet) : ${path}`

    const ext = extname(path).slice(1).toLowerCase()
    if (!ext) return `Fichier sans extension : ${path}`
    // Écart de conteneur : ce n'est pas bloquant (le repli du sélecteur a pu
    // jouer), mais c'est exactement le symptôme qu'on veut voir dans le journal.
    const attendu = expectedExt(
      action,
      this.profile,
      this.settings.get('audioFormat') ?? 'mp3',
      this.videoContainer
    )
    if (attendu !== 'auto' && ext !== attendu) {
      this.logger?.warn('file', `conteneur inattendu : attendu .${attendu}, obtenu .${ext} (${path})`)
    }
    return null
  }

  private handleError(id: string, message: string): void {
    this.active.delete(id)
    // Exclusion : si l'utilisateur a bougé la ligne entre-temps (pause,
    // annulation), ne rien faire. 'processing' reste un état de travail : un
    // échec de post-traitement doit pouvoir être rejoué.
    const item = this.db.get(id)
    if (!item || (item.status !== 'downloading' && item.status !== 'processing')) {
      this.tick()
      return
    }

    const rt = this.runtime.get(id) ?? newRuntime()
    const kind = classifyError(message)

    // 1) Fallback client YouTube (tv, mweb…) tant qu'il en reste.
    const clientCount = this.ytdlp.fallbackClientCount(item.url)
    if (isRetriable(kind) && rt.clientIndex + 1 < clientCount) {
      rt.clientIndex += 1
      this.runtime.set(id, rt)
      this.db.setStatus(id, 'pending', null)
      this.emitUpdated(id)
      this.tick()
      return
    }

    // 2) Auto-retry planifié (si activé et sous le plafond).
    if (
      this.settings.get('autoRetryEnabled') &&
      rt.autoRetryCount < this.settings.get('autoRetryMaxAttempts')
    ) {
      rt.autoRetryCount += 1
      rt.clientIndex = 0
      this.runtime.set(id, rt)
      const delay = this.settings.get('autoRetryIntervalSec') * 1000
      this.db.setStatus(
        id,
        'error',
        `Nouvelle tentative ${rt.autoRetryCount}/${this.settings.get('autoRetryMaxAttempts')}…`
      )
      this.emitUpdated(id)
      rt.retryTimer = setTimeout(() => {
        if (this.db.get(id)?.status === 'error') {
          this.db.setStatus(id, 'pending', null)
          this.emitUpdated(id)
          this.tick()
        }
      }, delay)
      return
    }

    // 3) Échec définitif : plus aucune tentative ne suivra, on efface les
    // cookies de session (rt.cookieFile est remis à null, un retry manuel
    // repartira donc sans --cookies plutôt qu'avec un fichier disparu).
    this.releaseCookies(rt)
    this.db.setStatus(id, 'error', userMessage(kind, message))
    this.emitUpdated(id)
    this.tick()
  }

  private clearRetryTimer(id: string): void {
    const rt = this.runtime.get(id)
    if (rt?.retryTimer) {
      clearTimeout(rt.retryTimer)
      rt.retryTimer = undefined
    }
  }

  private persistThrottled(id: string, p: DownloadProgress): void {
    const now = Date.now()
    if (now - (this.lastPersist.get(id) ?? 0) < 1000) return
    this.lastPersist.set(id, now)
    this.db.updateProgress(id, {
      status: p.status,
      progress: p.progress,
      downloadedBytes: p.downloadedBytes,
      totalBytes: p.totalBytes,
      speed: p.speed,
      eta: p.eta
    })
  }

  private emitUpdated(id: string): void {
    const item = this.db.get(id)
    if (item) this.cb.onUpdated(item)
  }

  killAll(): void {
    for (const rt of this.runtime.values()) if (rt.retryTimer) clearTimeout(rt.retryTimer)
    for (const r of this.active.values()) r.kill()
    this.active.clear()
  }
}
