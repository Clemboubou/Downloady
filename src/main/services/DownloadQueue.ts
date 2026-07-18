import { join } from 'path'
import { app } from 'electron'
import { randomUUID } from 'crypto'
import type { YtDlp, RunningDownload } from './YtDlp'
import type { DownloadsDB } from './DownloadsDB'
import type { Settings } from './Settings'
import type { DownloadItem, DownloadProgress, DownloadRequest, DownloadStatus } from '../../shared/ipc'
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
    private readonly cb: QueueCallbacks
  ) {}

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
    this.runtime.set(item.id, {
      clientIndex: 0,
      autoRetryCount: 0,
      cookieFile: req.cookieFile ?? null,
      userAgent: req.userAgent ?? null
    })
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
    this.runtime.set(id, {
      clientIndex: 0,
      autoRetryCount: 0,
      cookieFile: prev?.cookieFile ?? null,
      userAgent: prev?.userAgent ?? null
    })
    this.db.setStatus(id, 'pending', null)
    this.emitUpdated(id)
    this.tick()
  }

  cancel(id: string): void {
    this.clearRetryTimer(id)
    const running = this.active.get(id)
    if (running) {
      running.kill()
      this.active.delete(id)
    }
    this.runtime.delete(id)
    this.db.remove(id)
    this.tick()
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
    const rt = this.runtime.get(item.id) ?? { clientIndex: 0, autoRetryCount: 0 }
    this.runtime.set(item.id, rt)

    const outputTemplate = join(this.downloadDir, this.settings.get('filenameTemplate'))
    const mergeFormat = item.actionType === 'video' ? 'mp4' : undefined

    this.db.setStatus(item.id, 'downloading')
    this.emitUpdated(item.id)

    let finalPath: string | null = null

    const running = this.ytdlp.start(
      {
        url: item.url,
        formatSelector: item.formatSelector,
        outputTemplate,
        mergeFormat,
        subtitleLang: item.subtitleLang,
        clientIndex: rt.clientIndex,
        cookieFile: rt.cookieFile,
        userAgent: rt.userAgent
      },
      {
        onProgress: (p) => {
          const total = p.totalBytes
          const percent =
            total && total > 0 ? Math.min(100, (p.downloadedBytes / total) * 100) : item.progress
          const status: DownloadStatus = p.status === 'finished' ? 'processing' : 'downloading'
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
        onDone: () => {
          this.active.delete(item.id)
          this.db.setCompleted(item.id, finalPath ?? '')
          this.emitUpdated(item.id)
          this.tick()
        },
        onError: (message) => this.handleError(item.id, message)
      }
    )
    this.active.set(item.id, running)
  }

  private handleError(id: string, message: string): void {
    this.active.delete(id)
    // Exclusion : si l'utilisateur a bougé la ligne entre-temps, ne rien faire.
    const item = this.db.get(id)
    if (!item || item.status !== 'downloading') {
      this.tick()
      return
    }

    const rt = this.runtime.get(id) ?? { clientIndex: 0, autoRetryCount: 0 }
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

    // 3) Échec définitif.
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
