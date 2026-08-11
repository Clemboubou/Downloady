import { existsSync } from 'fs'
import { join, parse } from 'path'
import { randomUUID } from 'crypto'
import type { DownloadsDB } from './DownloadsDB'
import type { FFmpeg, TrimOptions, TrimTarget } from './FFmpeg'
import type { DownloadItem } from '../../shared/ipc'

/** Conteneurs déjà importables en montage : inutile de les réencoder. */
const SAFE_VIDEO_EXT = new Set(['mp4', 'mov', 'm4v'])
const SAFE_AUDIO_EXT = new Set(['mp3', 'm4a', 'aac', 'wav'])
/** Conteneurs sans piste vidéo (évite un filtre -vf inutile). */
const AUDIO_ONLY_EXT = new Set(['mp3', 'm4a', 'aac', 'opus', 'oga', 'ogg', 'wav', 'flac'])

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
    const ext = p.ext.replace('.', '').toLowerCase()
    // R7 : reprendre l'extension source revenait à redécouper du WebM/Opus en
    // WebM/Opus. On choisit donc explicitement le conteneur de sortie.
    const hasVideo = source.actionType !== 'audio' && !AUDIO_ONLY_EXT.has(ext)
    const dejaExploitable = hasVideo ? SAFE_VIDEO_EXT.has(ext) : SAFE_AUDIO_EXT.has(ext)
    const target: TrimTarget = dejaExploitable ? 'copy' : hasVideo ? 'mp4' : 'mp3'
    const outExt = target === 'copy' ? ext : target
    const output = join(p.dir, `${p.name}_decoupe.${outExt}`)
    const row = this.newRow(source, outExt, '(découpé)', 'trim')
    this.ffmpeg.trim(row.id, source.filePath, output, { ...opts, hasVideo, target }, {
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
