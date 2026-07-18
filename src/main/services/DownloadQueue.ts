import { join } from 'path'
import { app } from 'electron'
import { randomUUID } from 'crypto'
import type { YtDlp, RunningDownload } from './YtDlp'
import type { DownloadsDB } from './DownloadsDB'
import type { DownloadItem, DownloadProgress, DownloadRequest, DownloadStatus } from '../../shared/ipc'

interface QueueCallbacks {
  onProgress: (p: DownloadProgress) => void
  onUpdated: (item: DownloadItem) => void
}

/**
 * File de téléchargements avec limiteur de concurrence maison.
 * Un child yt-dlp par job ; pause = kill (reprise via -c) ; persistance SQLite.
 */
export class DownloadQueue {
  private concurrency = 3
  private downloadDir: string
  private active = new Map<string, RunningDownload>()
  private lastPersist = new Map<string, number>()

  constructor(
    private readonly ytdlp: YtDlp,
    private readonly db: DownloadsDB,
    private readonly cb: QueueCallbacks
  ) {
    this.downloadDir = join(app.getPath('downloads'), 'Downloady')
  }

  setConcurrency(n: number): void {
    this.concurrency = Math.max(1, Math.min(10, n))
    this.tick()
  }

  setDownloadDir(dir: string): void {
    this.downloadDir = dir
  }

  /** Ajoute une requête à la file et démarre si un slot est libre. */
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
    this.cb.onUpdated(item)
    this.tick()
    return item
  }

  pause(id: string): void {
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
    const item = this.db.get(id)
    if (!item) return
    this.db.setStatus(id, 'pending', null)
    this.emitUpdated(id)
    this.tick()
  }

  cancel(id: string): void {
    const running = this.active.get(id)
    if (running) {
      running.kill()
      this.active.delete(id)
    }
    this.db.remove(id)
    this.tick()
  }

  clearCompleted(): void {
    this.db.clearCompleted()
  }

  list(): DownloadItem[] {
    return this.db.all()
  }

  private countActive(): number {
    return this.active.size
  }

  /** Démarre autant de jobs pending que la concurrence l'autorise. */
  private tick(): void {
    if (this.countActive() >= this.concurrency) return
    const pending = this.db.all().filter((d) => d.status === 'pending')
    for (const item of pending) {
      if (this.countActive() >= this.concurrency) break
      if (this.active.has(item.id)) continue
      this.startJob(item)
    }
  }

  private startJob(item: DownloadItem): void {
    const outputTemplate = join(this.downloadDir, '%(title).200B [%(id)s].%(ext)s')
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
        subtitleLang: item.subtitleLang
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
          const path = finalPath ?? ''
          this.db.setCompleted(item.id, path)
          this.emitUpdated(item.id)
          this.tick()
        },
        onError: (message) => {
          this.active.delete(item.id)
          this.db.setStatus(item.id, 'error', message)
          this.emitUpdated(item.id)
          this.tick()
        }
      }
    )
    this.active.set(item.id, running)
  }

  private persistThrottled(id: string, p: DownloadProgress): void {
    const now = Date.now()
    const last = this.lastPersist.get(id) ?? 0
    if (now - last < 1000) return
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

  /** Tue tous les process en cours (fermeture de l'app). */
  killAll(): void {
    for (const r of this.active.values()) r.kill()
    this.active.clear()
  }
}
