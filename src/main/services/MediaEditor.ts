import { existsSync, renameSync, unlinkSync } from 'fs'
import { execFileSync } from 'child_process'
import { join, parse } from 'path'
import { randomUUID } from 'crypto'
import type { DownloadsDB } from './DownloadsDB'
import type { BinaryManager } from './BinaryManager'
import type { FFmpeg, TrimOptions, TrimTarget } from './FFmpeg'
import type { Logger } from './Logger'
import type { DownloadItem } from '../../shared/ipc'

/** Conteneurs déjà importables en montage : inutile de les réencoder. */
const SAFE_VIDEO_EXT = new Set(['mp4', 'mov', 'm4v'])
const SAFE_AUDIO_EXT = new Set(['mp3', 'm4a', 'aac', 'wav'])
/** Conteneurs sans piste vidéo — repli quand ffprobe n'est pas disponible. */
const AUDIO_ONLY_EXT = new Set(['mp3', 'm4a', 'aac', 'opus', 'oga', 'ogg', 'wav', 'flac'])

/**
 * Chemin de sortie libre : « nom.mp3 », puis « nom (1).mp3 », « nom (2).mp3 »…
 *
 * POURQUOI : les noms étaient déterministes et ffmpeg était lancé avec -y.
 * Convertir deux fois écrasait donc le premier résultat sans prévenir, et
 * convertir un .mp3 en .mp3 donnait entrée = sortie (ffmpeg refuse, message
 * cryptique).
 */
function cheminLibre(dir: string, base: string, ext: string): string {
  let candidat = join(dir, `${base}.${ext}`)
  let n = 1
  while (existsSync(candidat)) candidat = join(dir, `${base} (${n++}).${ext}`)
  return candidat
}

/**
 * Post-traitement d'un fichier déjà téléchargé (conversion MP3, découpe).
 * Crée une nouvelle ligne 'processing' → 'completed'/'error'.
 */
export class MediaEditor {
  constructor(
    private readonly db: DownloadsDB,
    private readonly ffmpeg: FFmpeg,
    private readonly bin: BinaryManager,
    private readonly onUpdated: (item: DownloadItem) => void,
    private readonly logger?: Logger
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

  /**
   * Le média a-t-il une VRAIE piste vidéo ? Sondé avec ffprobe (installé depuis
   * le correctif R3) au lieu d'être deviné depuis l'extension.
   * Une pochette d'album (attached_pic) n'est pas une piste vidéo : lui
   * appliquer un fondu -vf n'aurait aucun sens.
   */
  private aUnePisteVideo(input: string, repli: boolean): boolean {
    if (!this.bin.hasFfprobe()) return repli
    try {
      const sortie = execFileSync(
        this.bin.ffprobePath,
        [
          '-v',
          'error',
          '-select_streams',
          'v',
          '-show_entries',
          'stream=codec_type:stream_disposition=attached_pic',
          '-of',
          'csv=p=0',
          input
        ],
        { encoding: 'utf8', timeout: 30_000, windowsHide: true }
      )
      // Une ligne par flux vidéo : « video,0 » = vraie vidéo, « video,1 » = pochette.
      return sortie
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .some((l) => l.startsWith('video') && !/,\s*1$/.test(l))
    } catch (e) {
      this.logger?.warn(
        'ffprobe',
        `sondage impossible (${input}) : ${e instanceof Error ? e.message : 'inconnu'}`
      )
      return repli
    }
  }

  /**
   * Écrit d'abord dans un fichier temporaire, puis renomme : un ffmpeg
   * interrompu ne laisse jamais un fichier tronqué sous le nom définitif.
   */
  private lancer(
    rowId: string,
    sortie: string,
    executer: (temporaire: string, fin: { onDone: () => void; onError: (m: string) => void }) => void
  ): void {
    const p = parse(sortie)
    // L'extension est conservée : c'est elle qui indique le muxer à ffmpeg.
    const temporaire = join(p.dir, `.downloady-${randomUUID().slice(0, 8)}${p.ext}`)
    executer(temporaire, {
      onDone: () => {
        // Une autre conversion a pu prendre le nom entre-temps.
        const final = existsSync(sortie) ? cheminLibre(p.dir, p.name, p.ext.slice(1)) : sortie
        try {
          renameSync(temporaire, final)
        } catch (e) {
          const message = `Impossible de renommer le fichier produit : ${
            e instanceof Error ? e.message : 'erreur inconnue'
          }`
          this.logger?.error('media', message)
          this.db.setStatus(rowId, 'error', message)
          this.emit(rowId)
          return
        }
        this.logger?.info('media', `fichier produit : ${final}`)
        this.db.setCompleted(rowId, final)
        this.emit(rowId)
      },
      onError: (message) => {
        try {
          unlinkSync(temporaire)
        } catch {
          /* rien à nettoyer */
        }
        this.db.setStatus(rowId, 'error', message.slice(0, 300))
        this.emit(rowId)
      }
    })
  }

  convertToMp3(sourceId: string): DownloadItem {
    const source = this.db.get(sourceId)
    if (!source?.filePath || !existsSync(source.filePath)) {
      throw new Error('Fichier source introuvable')
    }
    const p = parse(source.filePath)
    const sortie = cheminLibre(p.dir, p.name, 'mp3')
    const row = this.newRow(source, 'mp3', '(MP3)', 'convert')
    const entree = source.filePath
    this.lancer(row.id, sortie, (temporaire, fin) =>
      this.ffmpeg.convertToMp3(row.id, entree, temporaire, fin)
    )
    return row
  }

  trim(sourceId: string, opts: TrimOptions): DownloadItem {
    const source = this.db.get(sourceId)
    if (!source?.filePath || !existsSync(source.filePath)) {
      throw new Error('Fichier source introuvable')
    }
    const entree = source.filePath
    const p = parse(entree)
    const ext = p.ext.replace('.', '').toLowerCase()
    // R7 : reprendre l'extension source revenait à redécouper du WebM/Opus en
    // WebM/Opus. On choisit donc explicitement le conteneur de sortie.
    const repli = source.actionType !== 'audio' && !AUDIO_ONLY_EXT.has(ext)
    const hasVideo = this.aUnePisteVideo(entree, repli)
    const dejaExploitable = hasVideo ? SAFE_VIDEO_EXT.has(ext) : SAFE_AUDIO_EXT.has(ext)
    const target: TrimTarget = dejaExploitable ? 'copy' : hasVideo ? 'mp4' : 'mp3'
    const outExt = target === 'copy' ? ext : target
    const sortie = cheminLibre(p.dir, `${p.name}_decoupe`, outExt)
    const row = this.newRow(source, outExt, '(découpé)', 'trim')
    this.lancer(row.id, sortie, (temporaire, fin) =>
      this.ffmpeg.trim(row.id, entree, temporaire, { ...opts, hasVideo, target }, fin)
    )
    return row
  }
}
