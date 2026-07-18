import { existsSync } from 'fs'
import { join, parse } from 'path'
import { randomUUID } from 'crypto'
import type { DownloadsDB } from './DownloadsDB'
import type { FFmpeg, TrimOptions } from './FFmpeg'
import type { DownloadItem } from '../../shared/ipc'

/**
 * Post-traitement d'un fichier déjà téléchargé (conversion MP3, découpe).
 * Crée une nouvelle ligne 'processing' → 'completed'/'error'.
 */
export class MediaEditor {
  constructor(
    private readonly db: DownloadsDB,
    private readonly ffmpeg: FFmpeg,
    private readonly onUpdated: (item: DownloadItem) => void
  ) {}

  private emit(id: string): void {
    const item = this.db.get(id)
    if (item) this.onUpdated(item)
  }

  private newRow(source: DownloadItem, ext: string, suffix: string, actionType: string): DownloadItem {
    const item: DownloadItem = {
      id: randomUUID().slice(0, 12),
      url: source.url,
      title: `${source.title} ${suffix}`,
      thumbnail: source.thumbnail,
      ext,
      formatSelector: '',
      actionType,
      subtitleLang: null,
      status: 'processing',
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
    this.onUpdated(item)
    return item
  }

  convertToMp3(sourceId: string): DownloadItem {
    const source = this.db.get(sourceId)
    if (!source?.filePath || !existsSync(source.filePath)) {
      throw new Error('Fichier source introuvable')
    }
    const p = parse(source.filePath)
    const output = join(p.dir, `${p.name}.mp3`)
    const row = this.newRow(source, 'mp3', '(MP3)', 'convert')
    this.ffmpeg.convertToMp3(row.id, source.filePath, output, {
      onDone: () => {
        this.db.setCompleted(row.id, output)
        this.emit(row.id)
      },
      onError: (message) => {
        this.db.setStatus(row.id, 'error', message.slice(0, 300))
        this.emit(row.id)
      }
    })
    return row
  }

  trim(sourceId: string, opts: TrimOptions): DownloadItem {
    const source = this.db.get(sourceId)
    if (!source?.filePath || !existsSync(source.filePath)) {
      throw new Error('Fichier source introuvable')
    }
    const p = parse(source.filePath)
    const output = join(p.dir, `${p.name}_decoupe${p.ext}`)
    const row = this.newRow(source, source.ext, '(découpé)', 'trim')
    this.ffmpeg.trim(row.id, source.filePath, output, opts, {
      onDone: () => {
        this.db.setCompleted(row.id, output)
        this.emit(row.id)
      },
      onError: (message) => {
        this.db.setStatus(row.id, 'error', message.slice(0, 300))
        this.emit(row.id)
      }
    })
    return row
  }
}
