import { existsSync, renameSync, statSync, unlinkSync } from 'fs'
import { stat } from 'fs/promises'
import { execFile, execFileSync } from 'child_process'
import { join, parse } from 'path'
import { randomUUID } from 'crypto'
import { pathToFileURL } from 'url'
import type { DownloadsDB } from './DownloadsDB'
import type { BinaryManager } from './BinaryManager'
import type { FFmpeg, FFmpegHandlers, TrimOptions, TrimTarget } from './FFmpeg'
import type { Logger } from './Logger'
import type { ConvertTarget, DownloadItem, MediaProbe } from '../../shared/ipc'
import { planCompression } from '../../shared/compress'

/** Nouveaux essais si le fichier dépasse la taille visée (le débit réel peut déraper). */
const COMPRESS_REESSAIS = 2

/** Conteneurs déjà importables en montage : inutile de les réencoder. */
const SAFE_VIDEO_EXT = new Set(['mp4', 'mov', 'm4v'])
const SAFE_AUDIO_EXT = new Set(['mp3', 'm4a', 'aac', 'wav'])
/** Conteneurs sans piste vidéo — repli quand ffprobe n'est pas disponible. */
const AUDIO_ONLY_EXT = new Set(['mp3', 'm4a', 'aac', 'opus', 'oga', 'ogg', 'wav', 'flac'])

const CIBLES: readonly ConvertTarget[] = ['mp3', 'm4a', 'wav', 'mp4']
/** Formats de pixel H.264 que Vegas décode : le 10 bits (Hi10P) est refusé. */
const PIX_FMT_SURS = new Set(['yuv420p', 'yuvj420p'])

/** Une seule passe ffprobe en JSON : codecs, dimensions, durée, pochette. */
const SONDE_ARGS = [
  '-v',
  'error',
  '-print_format',
  'json',
  '-show_entries',
  'format=duration,size,bit_rate,format_name:' +
    'stream=codec_type,codec_name,width,height,avg_frame_rate,r_frame_rate,pix_fmt,duration:' +
    'stream_disposition=attached_pic'
]

interface Analyse {
  infos: MediaProbe
  /** Format de pixel de la piste vidéo (non exposé au renderer). */
  pixFmt: string | null
}

function nombre(v: unknown): number | null {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : typeof v === 'number' ? v : NaN
  return Number.isFinite(n) && n >= 0 ? n : null
}

/** « 30000/1001 » → 29.97 ; « 0/0 » (pochette, flux sans cadence) → null. */
function cadence(v: unknown): number | null {
  const m = typeof v === 'string' ? /^(\d+)(?:\/(\d+))?$/.exec(v) : null
  if (!m) return null
  const fps = Number(m[1]) / Number(m[2] ?? 1)
  return Number.isFinite(fps) && fps > 0 ? Math.round(fps * 100) / 100 : null
}

function analyser(json: string, fichier: string): Analyse | null {
  let brut: { format?: Record<string, unknown>; streams?: Array<Record<string, unknown>> }
  try {
    brut = JSON.parse(json)
  } catch {
    return null
  }
  const flux = Array.isArray(brut.streams) ? brut.streams : []
  // Une pochette d'album (attached_pic) n'est pas une piste vidéo : lui
  // appliquer un fondu ou la « convertir en MP4 » n'aurait aucun sens.
  const video = flux.find(
    (s) =>
      s.codec_type === 'video' &&
      (s.disposition as Record<string, unknown> | undefined)?.attached_pic !== 1
  )
  const audio = flux.find((s) => s.codec_type === 'audio')
  if (!video && !audio) return null

  const format = brut.format ?? {}
  // Certains conteneurs (WebM issu d'un flux) n'ont pas de durée globale.
  const durees = flux.map((s) => nombre(s.duration)).filter((d): d is number => d !== null)
  const durationSec = nombre(format.duration) ?? (durees.length ? Math.max(...durees) : null)
  const debit = nombre(format.bit_rate)
  // ffprobe nomme une FAMILLE (« mov,mp4,m4a,3gp… ») : l'extension est plus parlante.
  const nomFormat = typeof format.format_name === 'string' ? format.format_name : null
  const ext = parse(fichier).ext.slice(1).toLowerCase()
  const container = nomFormat && !nomFormat.includes(',') ? nomFormat : ext || nomFormat

  return {
    infos: {
      durationSec: durationSec !== null && durationSec > 0 ? durationSec : null,
      sizeBytes: nombre(format.size),
      width: video ? nombre(video.width) : null,
      height: video ? nombre(video.height) : null,
      fps: video ? (cadence(video.avg_frame_rate) ?? cadence(video.r_frame_rate)) : null,
      vcodec: video && typeof video.codec_name === 'string' ? video.codec_name : null,
      acodec: audio && typeof audio.codec_name === 'string' ? audio.codec_name : null,
      bitrateKbps: debit !== null ? Math.round(debit / 1000) : null,
      container
    },
    pixFmt: video && typeof video.pix_fmt === 'string' ? video.pix_fmt : null
  }
}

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

function supprimer(fichier: string): void {
  try {
    unlinkSync(fichier)
  } catch {
    /* rien à nettoyer */
  }
}

/**
 * Post-traitement d'un fichier déjà téléchargé (conversion, découpe, sondage).
 * Crée une nouvelle ligne 'processing' → 'completed'/'error'.
 */
export class MediaEditor {
  /** Sondages déjà faits, par fichier + taille + date : la médiathèque les redemande à chaque ouverture. */
  private sondes = new Map<string, MediaProbe>()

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

  /** Ligne terminée dont le fichier existe encore — sinon erreur lisible. */
  private sourceValide(sourceId: unknown): DownloadItem & { filePath: string } {
    // V2 : l'id vient du renderer ; seule une ligne connue de la base donne un chemin.
    const source = typeof sourceId === 'string' ? this.db.get(sourceId) : null
    if (!source?.filePath || !existsSync(source.filePath)) {
      throw new Error('Fichier source introuvable')
    }
    if (source.status !== 'completed') throw new Error('Ce fichier n’est pas encore terminé')
    return source as DownloadItem & { filePath: string }
  }

  private avertirSonde(fichier: string, e: unknown): void {
    this.logger?.warn(
      'ffprobe',
      `sondage impossible (${fichier}) : ${e instanceof Error ? e.message : 'inconnu'}`
    )
  }

  /** Sondage asynchrone ; null si ffprobe est absent ou ne comprend pas le fichier. */
  private sonder(fichier: string): Promise<Analyse | null> {
    if (!this.bin.hasFfprobe()) return Promise.resolve(null)
    return new Promise((resolve) => {
      execFile(
        this.bin.ffprobePath,
        [...SONDE_ARGS, fichier],
        { encoding: 'utf8', timeout: 30_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
        (err, stdout) => {
          if (err) {
            this.avertirSonde(fichier, err)
            resolve(null)
            return
          }
          resolve(analyser(String(stdout), fichier))
        }
      )
    })
  }

  /** Variante bloquante, pour trim() dont la signature est synchrone. */
  private sonderSync(fichier: string): Analyse | null {
    if (!this.bin.hasFfprobe()) return null
    try {
      const sortie = execFileSync(this.bin.ffprobePath, [...SONDE_ARGS, fichier], {
        encoding: 'utf8',
        timeout: 30_000,
        windowsHide: true
      })
      return analyser(sortie, fichier)
    } catch (e) {
      this.avertirSonde(fichier, e)
      return null
    }
  }

  /**
   * Écrit d'abord dans un fichier temporaire, puis renomme : un ffmpeg
   * interrompu ne laisse jamais un fichier tronqué sous le nom définitif.
   */
  private lancer(
    rowId: string,
    sortie: string,
    executer: (temporaire: string, fin: FFmpegHandlers) => void
  ): void {
    const p = parse(sortie)
    // L'extension est conservée : c'est elle qui indique le muxer à ffmpeg.
    const temporaire = join(p.dir, `.downloady-${randomUUID().slice(0, 8)}${p.ext}`)
    executer(temporaire, {
      onProgress: ({ ratio, etaSec }) => {
        // « Annuler » côté interface retire la ligne de la base (canal
        // download:cancel) sans connaître ffmpeg : une ligne disparue vaut donc
        // ordre d'arrêt, sinon l'encodage continuait pour rien jusqu'au bout.
        if (!this.db.get(rowId)) {
          this.ffmpeg.kill(rowId)
          return
        }
        if (ratio === null) return
        this.db.updateProgress(rowId, {
          status: 'processing',
          // 100 % est réservé au fichier renommé et vérifié.
          progress: Math.min(99, Math.round(ratio * 1000) / 10),
          downloadedBytes: 0,
          totalBytes: null,
          speed: null,
          eta: etaSec !== null ? Math.round(etaSec) : null
        })
        this.emit(rowId)
      },
      onCancel: () => {
        supprimer(temporaire)
        this.db.remove(rowId)
      },
      onDone: () => {
        // Ligne retirée pendant la toute fin du traitement : ne pas laisser un
        // fichier que plus rien ne référence.
        if (!this.db.get(rowId)) {
          supprimer(temporaire)
          return
        }
        // Une autre conversion a pu prendre le nom entre-temps.
        const final = existsSync(sortie) ? cheminLibre(p.dir, p.name, p.ext.slice(1)) : sortie
        try {
          renameSync(temporaire, final)
        } catch (e) {
          supprimer(temporaire)
          const message = `Impossible de renommer le fichier produit : ${
            e instanceof Error ? e.message : 'erreur inconnue'
          }`
          this.logger?.error('media', message)
          this.db.setStatus(rowId, 'error', message)
          this.emit(rowId)
          return
        }
        this.logger?.info('media', `fichier produit : ${final}`)
        // La taille n'était jamais renseignée pour les fichiers produits ici :
        // la médiathèque ne pouvait ni l'afficher ni trier dessus.
        try {
          const taille = statSync(final).size
          this.db.updateProgress(rowId, {
            status: 'processing',
            progress: 100,
            downloadedBytes: taille,
            totalBytes: taille,
            speed: null,
            eta: null
          })
        } catch {
          /* taille facultative */
        }
        this.db.setCompleted(rowId, final)
        this.emit(rowId)
      },
      onError: (message) => {
        supprimer(temporaire)
        this.db.setStatus(rowId, 'error', message.slice(0, 300))
        this.emit(rowId)
      }
    })
  }

  /**
   * Convertit vers un format de montage. Nouvelle ligne, original conservé.
   * Les flux déjà en H.264 / AAC sont recopiés sans réencodage.
   */
  async convert(sourceId: string, target: ConvertTarget): Promise<DownloadItem> {
    // V2 : la cible vient du renderer, elle finit dans une extension de fichier.
    if (!CIBLES.includes(target)) throw new Error('Format de conversion inconnu')
    const source = this.sourceValide(sourceId)
    const entree = source.filePath
    const p = parse(entree)
    const ext = p.ext.replace('.', '').toLowerCase()
    const analyse = await this.sonder(entree)
    const hasVideo = analyse
      ? analyse.infos.vcodec !== null
      : source.actionType !== 'audio' && !AUDIO_ONLY_EXT.has(ext)
    if (target === 'mp4' && !hasVideo) {
      throw new Error('Ce fichier ne contient que de l’audio : impossible d’en faire une vidéo')
    }
    if (analyse && analyse.infos.acodec === null && target !== 'mp4') {
      throw new Error('Ce fichier ne contient aucune piste audio')
    }

    const sortie = cheminLibre(p.dir, p.name, target)
    const row = this.newRow(source, target, `(${target.toUpperCase()})`, 'convert')
    this.lancer(row.id, sortie, (temporaire, fin) =>
      this.ffmpeg.convert(
        row.id,
        entree,
        temporaire,
        {
          target,
          copyVideo:
            analyse?.infos.vcodec === 'h264' && PIX_FMT_SURS.has(analyse.pixFmt ?? ''),
          copyAudio: analyse?.infos.acodec === 'aac',
          durationSec: analyse?.infos.durationSec ?? null
        },
        fin
      )
    )
    return row
  }

  convertToMp3(sourceId: string): Promise<DownloadItem> {
    return this.convert(sourceId, 'mp3')
  }

  /**
   * Ajoute à la médiathèque un fichier choisi dans la boîte de dialogue du main.
   * Le chemin ne vient jamais du renderer : ce fichier devient ouvrable et
   * supprimable depuis l'interface, comme un téléchargement.
   */
  addFile(chemin: string): DownloadItem {
    if (!statSync(chemin).isFile()) throw new Error('Ce chemin n’est pas un fichier')
    const connu = this.db
      .all()
      .find(
        (i) => i.status === 'completed' && i.filePath?.toLowerCase() === chemin.toLowerCase()
      )
    if (connu) return connu

    const p = parse(chemin)
    const id = randomUUID().slice(0, 12)
    this.db.insert({
      id,
      url: pathToFileURL(chemin).href,
      title: p.name,
      thumbnail: null,
      ext: p.ext.slice(1).toLowerCase(),
      formatSelector: '',
      actionType: 'import',
      subtitleLang: null,
      status: 'processing',
      progress: 100,
      downloadedBytes: 0,
      totalBytes: null,
      speed: null,
      eta: null,
      filePath: null,
      errorMessage: null,
      createdAt: Date.now()
    })
    this.db.setCompleted(id, chemin)
    const ligne = this.db.get(id)
    if (!ligne) throw new Error('Ajout du fichier impossible')
    this.onUpdated(ligne)
    return ligne
  }

  /**
   * Compresse une vidéo sous une taille visée. Nouvelle ligne, original conservé.
   * La taille est un plafond : le débit de l'encodeur peut dépasser sa consigne,
   * le fichier produit est donc mesuré, et réencodé plus bas s'il déborde.
   */
  async compress(sourceId: string, targetBytes: number): Promise<DownloadItem> {
    const source = this.sourceValide(sourceId)
    const entree = source.filePath
    const analyse = await this.sonder(entree)
    const infos = analyse?.infos
    if (!infos?.vcodec || !infos.width || !infos.height) {
      throw new Error('Aucune piste vidéo lisible dans ce fichier')
    }
    if (!infos.durationSec) throw new Error('Durée du fichier illisible')
    if (statSync(entree).size <= targetBytes) {
      throw new Error('Le fichier est déjà sous cette taille')
    }
    const plan = planCompression(
      {
        durationSec: infos.durationSec,
        width: infos.width,
        height: infos.height,
        fps: infos.fps,
        hasAudio: infos.acodec !== null
      },
      targetBytes
    )
    if (!plan) throw new Error('Taille visée trop petite pour cette durée')

    const p = parse(entree)
    const sortie = cheminLibre(p.dir, `${p.name}_compresse`, 'mp4')
    const row = this.newRow(source, 'mp4', '(compressé)', 'compress')
    this.lancer(row.id, sortie, (temporaire, fin) => {
      const encoder = (videoKbps: number, reste: number): void => {
        this.ffmpeg.compress(
          row.id,
          entree,
          temporaire,
          {
            videoKbps,
            audioKbps: plan.audioKbps,
            scaleHeight: plan.scaleHeight,
            fps: infos.fps,
            durationSec: infos.durationSec as number,
            dixBits: /^p01[02]|p1[02](le|be)$/.test(analyse?.pixFmt ?? '')
          },
          {
            ...fin,
            onDone: () => {
              let taille: number
              try {
                taille = statSync(temporaire).size
              } catch {
                fin.onDone()
                return
              }
              // Ligne annulée pendant la fin de l'encodage : fin.onDone nettoie.
              if (taille <= targetBytes || !this.db.get(row.id)) {
                fin.onDone()
                return
              }
              if (reste === 0) {
                this.logger?.warn('media', `taille visée dépassée : ${taille} > ${targetBytes}`)
                fin.onDone()
                return
              }
              const suivant = Math.floor(videoKbps * (targetBytes / taille) * 0.97)
              this.logger?.info('media', `${taille} > ${targetBytes} : nouvel essai à ${suivant} kb/s`)
              encoder(suivant, reste - 1)
            }
          }
        )
      }
      encoder(plan.videoKbps, COMPRESS_REESSAIS)
    })
    return row
  }

  /**
   * Caractéristiques d'un fichier de la médiathèque. Ne lève jamais.
   * null = fichier absent du disque ; un fichier présent que ffprobe ne sait
   * pas lire renvoie sa taille seule (l'interface distingue ainsi « introuvable »
   * de « non analysable »).
   */
  async probe(id: string): Promise<MediaProbe | null> {
    try {
      const item = typeof id === 'string' ? this.db.get(id) : null
      if (!item?.filePath) return null
      const fichier = item.filePath
      const s = await stat(fichier).catch(() => null)
      if (!s?.isFile()) return null

      const cle = `${fichier}|${s.size}|${s.mtimeMs}`
      const connu = this.sondes.get(cle)
      if (connu) return connu

      const analyse = await this.sonder(fichier)
      if (!analyse) {
        return {
          durationSec: null,
          sizeBytes: s.size,
          width: null,
          height: null,
          fps: null,
          vcodec: null,
          acodec: null,
          bitrateKbps: null,
          container: parse(fichier).ext.slice(1).toLowerCase() || null
        }
      }
      const infos: MediaProbe = { ...analyse.infos, sizeBytes: s.size }
      this.sondes.set(cle, infos)
      return infos
    } catch (e) {
      this.logger?.warn('media', `probe : ${e instanceof Error ? e.message : 'inconnu'}`)
      return null
    }
  }

  /**
   * Arrête une conversion ou une découpe en cours et retire sa ligne.
   * Renvoie false si l'id ne correspond à aucun traitement actif.
   */
  cancel(id: string): boolean {
    return typeof id === 'string' && this.ffmpeg.kill(id)
  }

  trim(sourceId: string, opts: TrimOptions): DownloadItem {
    const source = this.sourceValide(sourceId)
    // V2 : ces nombres viennent du renderer et finissent en arguments ffmpeg
    // (-ss, -t, filtres) ; un NaN ou une chaîne y produirait n'importe quoi.
    const lu = [opts?.start, opts?.end, opts?.fadeIn ?? 0, opts?.fadeOut ?? 0]
    if (!lu.every((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0)) {
      throw new Error('Paramètres de découpe invalides')
    }
    const start = opts.start
    let end = opts.end

    const entree = source.filePath
    const p = parse(entree)
    const ext = p.ext.replace('.', '').toLowerCase()
    const analyse = this.sonderSync(entree)
    const duree = analyse?.infos.durationSec ?? null
    if (duree !== null) {
      if (start >= duree) throw new Error('Le début dépasse la durée du fichier')
      // Une fin au-delà du fichier faussait la position du fondu de sortie
      // (calé sur une durée qui n'existe pas : jamais entendu).
      end = Math.min(end, duree)
    }
    if (end <= start) throw new Error('La fin doit être après le début')
    const longueur = end - start
    const fadeIn = Math.min(opts.fadeIn ?? 0, longueur)
    const fadeOut = Math.min(opts.fadeOut ?? 0, longueur - fadeIn)

    // R7 : reprendre l'extension source revenait à redécouper du WebM/Opus en
    // WebM/Opus. On choisit donc explicitement le conteneur de sortie.
    const hasVideo = analyse
      ? analyse.infos.vcodec !== null
      : source.actionType !== 'audio' && !AUDIO_ONLY_EXT.has(ext)
    // Un .mp4 peut contenir de l'AV1 : l'extension seule ne garantit rien.
    const codecsSurs =
      !analyse ||
      !hasVideo ||
      (analyse.infos.vcodec === 'h264' &&
        [null, 'aac', 'mp3'].includes(analyse.infos.acodec))
    const dejaExploitable =
      (hasVideo ? SAFE_VIDEO_EXT.has(ext) : SAFE_AUDIO_EXT.has(ext)) && codecsSurs
    const target: TrimTarget = dejaExploitable ? 'copy' : hasVideo ? 'mp4' : 'mp3'
    const outExt = target === 'copy' ? ext : target
    const sortie = cheminLibre(p.dir, `${p.name}_decoupe`, outExt)
    const row = this.newRow(source, outExt, '(découpé)', 'trim')
    this.lancer(row.id, sortie, (temporaire, fin) =>
      this.ffmpeg.trim(
        row.id,
        entree,
        temporaire,
        { start, end, fadeIn, fadeOut, hasVideo, target },
        fin
      )
    )
    return row
  }
}
