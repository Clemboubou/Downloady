import { spawn, execFile } from 'child_process'
import { promisify } from 'util'
import type { BinaryManager } from './BinaryManager'
import type { MediaFormat, MediaInfo, SubtitleTrack } from '../../shared/ipc'

const execFileAsync = promisify(execFile)

/** Rejette une valeur URL non fiable qui pourrait être interprétée comme un flag. */
function assertSafeUrl(url: string): void {
  if (typeof url !== 'string' || url.length === 0) throw new Error('URL vide')
  if (url.startsWith('-')) throw new Error('URL invalide (commence par -)')
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new Error('URL invalide')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Seules les URL http(s) sont acceptées')
  }
}

/** Ligne brute de progression émise par notre --progress-template. */
export interface RawProgress {
  status: string
  downloadedBytes: number
  totalBytes: number | null
  speed: number | null
  eta: number | null
}

const PROGRESS_PREFIX = 'DLPROG;'
const PROGRESS_TEMPLATE =
  'download:DLPROG;%(progress.status)s;%(progress.downloaded_bytes)s;%(progress.total_bytes)s;%(progress.total_bytes_estimate)s;%(progress.speed)s;%(progress.eta)s'

function num(v: string | undefined): number | null {
  if (v === undefined || v === 'NA' || v === 'None' || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

/** Handle d'un téléchargement en cours (permet pause/annulation). */
export interface RunningDownload {
  kill: () => void
}

/**
 * Pilote yt-dlp en subprocess. Deux usages : analyse (--dump-single-json) et
 * téléchargement (--progress-template parseable). Toujours args en tableau,
 * shell:false, `--` avant l'URL.
 */
export class YtDlp {
  constructor(private readonly bin: BinaryManager) {}

  private baseEnvArgs(): string[] {
    // Pointe yt-dlp vers notre ffmpeg géré.
    return ['--ffmpeg-location', this.bin.ffmpegDir]
  }

  /** Analyse une URL et renvoie des métadonnées normalisées pour l'UI. */
  async analyze(url: string): Promise<MediaInfo> {
    assertSafeUrl(url)
    const args = [
      '--dump-single-json',
      '--no-warnings',
      '--no-playlist',
      ...this.baseEnvArgs(),
      '--',
      url
    ]
    const { stdout } = await execFileAsync(this.bin.ytdlpPath, args, {
      maxBuffer: 64 * 1024 * 1024,
      timeout: 120_000
    })
    const raw = JSON.parse(stdout)
    return this.normalize(raw, url)
  }

  private normalize(raw: any, url: string): MediaInfo {
    const isPlaylist = raw._type === 'playlist' || Array.isArray(raw.entries)

    const formats: MediaFormat[] = Array.isArray(raw.formats)
      ? raw.formats
          .filter((f: any) => f.url || f.format_id)
          // Exclure les storyboards / miniatures animées (pas du média téléchargeable).
          .filter((f: any) => f.protocol !== 'mhtml' && f.ext !== 'mhtml')
          .filter((f: any) => !(f.vcodec === 'none' && f.acodec === 'none'))
          .map((f: any): MediaFormat => {
            const vcodec = f.vcodec && f.vcodec !== 'none' ? f.vcodec : null
            const acodec = f.acodec && f.acodec !== 'none' ? f.acodec : null
            const kind: MediaFormat['kind'] =
              vcodec && acodec ? 'progressive' : vcodec ? 'video' : 'audio'
            return {
              formatId: String(f.format_id),
              ext: f.ext ?? '',
              note: f.format_note ?? null,
              vcodec,
              acodec,
              width: f.width ?? null,
              height: f.height ?? null,
              fps: f.fps ?? null,
              filesize: f.filesize ?? f.filesize_approx ?? null,
              tbr: f.tbr ?? null,
              abr: f.abr ?? null,
              protocol: f.protocol ?? null,
              resolution: f.resolution ?? (f.height ? `${f.width}x${f.height}` : null),
              kind
            }
          })
      : []

    const subtitles: SubtitleTrack[] = []
    const collect = (obj: any, auto: boolean): void => {
      if (!obj) return
      for (const lang of Object.keys(obj)) {
        const tracks = obj[lang]
        const name = Array.isArray(tracks) && tracks[0]?.name ? tracks[0].name : lang
        subtitles.push({ lang, name, auto })
      }
    }
    collect(raw.subtitles, false)
    collect(raw.automatic_captions, true)

    const bestThumb =
      Array.isArray(raw.thumbnails) && raw.thumbnails.length
        ? raw.thumbnails[raw.thumbnails.length - 1].url
        : (raw.thumbnail ?? null)

    return {
      id: String(raw.id ?? ''),
      title: raw.title ?? raw.id ?? 'Sans titre',
      uploader: raw.uploader ?? raw.channel ?? null,
      duration: raw.duration ?? null,
      thumbnail: bestThumb,
      webpageUrl: raw.webpage_url ?? url,
      extractor: raw.extractor_key ?? raw.extractor ?? null,
      isPlaylist,
      playlistCount: raw.playlist_count ?? null,
      formats,
      subtitles,
      entries: isPlaylist
        ? (raw.entries ?? []).map((e: any) => ({
            id: String(e.id ?? ''),
            title: e.title ?? '',
            url: e.url ?? e.webpage_url ?? '',
            duration: e.duration ?? null
          }))
        : []
    }
  }

  /**
   * Démarre un téléchargement. Émet la progression via onProgress, le chemin
   * final via onFilePath. Renvoie un handle pour tuer le process (pause/cancel).
   */
  start(
    opts: {
      url: string
      formatSelector: string
      outputTemplate: string
      mergeFormat?: string
      subtitleLang?: string | null
      extraArgs?: string[]
    },
    handlers: {
      onProgress?: (p: RawProgress) => void
      onFilePath?: (path: string) => void
      onDone?: () => void
      onError?: (message: string) => void
    }
  ): RunningDownload {
    assertSafeUrl(opts.url)

    const args = [
      '--newline',
      '--no-warnings',
      '--progress-template',
      PROGRESS_TEMPLATE,
      '--print',
      'after_move:DLFILE;%(filepath)s',
      '-f',
      opts.formatSelector,
      '--no-playlist',
      '-c',
      '--retries',
      '10',
      '--fragment-retries',
      '20',
      ...this.baseEnvArgs(),
      '-o',
      opts.outputTemplate
    ]
    if (opts.mergeFormat) args.push('--merge-output-format', opts.mergeFormat)
    if (opts.subtitleLang) {
      args.push('--write-subs', '--sub-langs', opts.subtitleLang, '--embed-subs')
    }
    if (opts.extraArgs) args.push(...opts.extraArgs)
    args.push('--', opts.url)

    const child = spawn(this.bin.ytdlpPath, args, { windowsHide: true })
    let stderrTail = ''

    const handleLine = (line: string): void => {
      if (line.startsWith(PROGRESS_PREFIX)) {
        const [, status, dl, total, estimate, speed, eta] = line.split(';')
        handlers.onProgress?.({
          status: status ?? 'downloading',
          downloadedBytes: num(dl) ?? 0,
          totalBytes: num(total) ?? num(estimate),
          speed: num(speed),
          eta: num(eta)
        })
      } else if (line.startsWith('DLFILE;')) {
        handlers.onFilePath?.(line.slice('DLFILE;'.length).trim())
      }
    }

    let outBuf = ''
    child.stdout.on('data', (d: Buffer) => {
      outBuf += d.toString()
      let i: number
      while ((i = outBuf.indexOf('\n')) >= 0) {
        handleLine(outBuf.slice(0, i).trim())
        outBuf = outBuf.slice(i + 1)
      }
    })
    child.stderr.on('data', (d: Buffer) => {
      stderrTail = (stderrTail + d.toString()).slice(-2000)
    })

    child.on('error', (err) => handlers.onError?.(err.message))
    child.on('close', (code, signal) => {
      if (signal) return // tué volontairement (pause/cancel) — géré par l'appelant
      if (code === 0) handlers.onDone?.()
      else handlers.onError?.(stderrTail.trim() || `yt-dlp a quitté avec le code ${code}`)
    })

    return {
      kill: () => {
        try {
          child.kill('SIGKILL')
        } catch {
          /* déjà mort */
        }
      }
    }
  }
}
