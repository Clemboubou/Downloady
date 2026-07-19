import { spawn, execFile } from 'child_process'
import { promisify } from 'util'
import { delimiter } from 'path'
import type { BinaryManager } from './BinaryManager'
import type { Settings } from './Settings'
import type { MediaFormat, MediaInfo, SubtitleTrack } from '../../shared/ipc'
import { isYoutube } from './errors'

const execFileAsync = promisify(execFile)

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

export interface RunningDownload {
  kill: () => void
}

/** Ordre des clients YouTube essayés en secours (le premier = défaut yt-dlp). */
export const YT_CLIENT_FALLBACK = ['', 'tv,mweb', 'android_vr,web_safari']

/**
 * Pilote yt-dlp en subprocess. Intègre les réglages (proxy, cookies, PATH Deno)
 * et un système de client YouTube de secours.
 */
export class YtDlp {
  constructor(
    private readonly bin: BinaryManager,
    private readonly settings: Settings
  ) {}

  /** Env des subprocess : ajoute le dossier bin au PATH (pour que yt-dlp trouve Deno/ffmpeg). */
  private env(): NodeJS.ProcessEnv {
    const path = `${this.bin.dir}${delimiter}${process.env.PATH ?? ''}`
    return { ...process.env, PATH: path, Path: path }
  }

  /** Arguments communs dérivés des réglages (proxy, cookies, ffmpeg, fragments). */
  private settingsArgs(skipCookiesFromBrowser = false): string[] {
    const args = ['--ffmpeg-location', this.bin.ffmpegDir]
    const proxy = this.settings.get('proxy')
    if (proxy) args.push('--proxy', proxy)
    const cookies = this.settings.get('cookiesFromBrowser')
    // Un cookieFile de session (navigateur) prime sur cookies-from-browser (évite le conflit).
    if (cookies && !skipCookiesFromBrowser) args.push('--cookies-from-browser', cookies)
    const frags = this.settings.get('concurrentFragments')
    if (frags && frags > 1) args.push('--concurrent-fragments', String(frags))
    return args
  }

  private clientArgs(url: string, client: string): string[] {
    if (!client || !isYoutube(url)) return []
    return ['--extractor-args', `youtube:player_client=${client}`]
  }

  /** Clients à essayer selon l'URL et le réglage. */
  private clients(url: string): string[] {
    if (isYoutube(url) && this.settings.get('youtubeClientFallback')) return YT_CLIENT_FALLBACK
    return ['']
  }

  /** Analyse une URL. Essaie plusieurs clients YouTube en secours si besoin. */
  async analyze(url: string): Promise<MediaInfo> {
    assertSafeUrl(url)
    const clients = this.clients(url)
    let lastErr: unknown
    for (const client of clients) {
      try {
        return await this.runAnalyze(url, client)
      } catch (e) {
        lastErr = e
        // continue vers le client suivant
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('Analyse impossible')
  }

  private async runAnalyze(url: string, client: string): Promise<MediaInfo> {
    const args = [
      '--dump-single-json',
      '--no-warnings',
      '--no-playlist',
      ...this.settingsArgs(),
      ...this.clientArgs(url, client),
      '--',
      url
    ]
    const { stdout } = await execFileAsync(this.bin.ytdlpPath, args, {
      maxBuffer: 128 * 1024 * 1024,
      timeout: 120_000,
      env: this.env()
    })
    return this.normalize(JSON.parse(stdout), url)
  }

  private normalize(raw: any, url: string): MediaInfo {
    const isPlaylist = raw._type === 'playlist' || Array.isArray(raw.entries)

    const formats: MediaFormat[] = Array.isArray(raw.formats)
      ? raw.formats
          .filter((f: any) => f.url || f.format_id)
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

  /** Nombre de clients de secours disponibles pour une URL (pour la logique de retry). */
  fallbackClientCount(url: string): number {
    return this.clients(url).length
  }

  /** Analyse une liste d'URL avec une concurrence bornée (mode bulk). */
  async analyzeMany(
    urls: string[],
    onResult?: (r: import('../../shared/ipc').BulkAnalyzeResult) => void
  ): Promise<import('../../shared/ipc').BulkAnalyzeResult[]> {
    const results: import('../../shared/ipc').BulkAnalyzeResult[] = new Array(urls.length)
    let cursor = 0
    const worker = async (): Promise<void> => {
      while (cursor < urls.length) {
        const i = cursor++
        const url = urls[i]
        let res: import('../../shared/ipc').BulkAnalyzeResult
        try {
          const info = await this.analyze(url)
          const heights = [
            ...new Set(
              info.formats
                .filter((f) => (f.kind === 'video' || f.kind === 'progressive') && f.height)
                .map((f) => f.height as number)
            )
          ].sort((a, b) => b - a)
          res = {
            url,
            status: 'ok',
            title: info.title,
            thumbnail: info.thumbnail,
            heights,
            hasAudio: info.formats.some((f) => f.kind === 'audio' || f.kind === 'progressive'),
            error: null
          }
        } catch (e) {
          res = {
            url,
            status: 'error',
            title: null,
            thumbnail: null,
            heights: [],
            hasAudio: false,
            error: e instanceof Error ? e.message : 'Échec'
          }
        }
        results[i] = res
        onResult?.(res)
      }
    }
    const pool = Array.from({ length: Math.min(4, urls.length) }, () => worker())
    await Promise.all(pool)
    return results
  }

  /** Développe une playlist en liste d'URL (mode flat, rapide). */
  async expandPlaylist(url: string): Promise<import('../../shared/ipc').PlaylistExpansion> {
    assertSafeUrl(url)
    const args = [
      '--flat-playlist',
      '--dump-single-json',
      '--no-warnings',
      ...this.settingsArgs(),
      '--',
      url
    ]
    const { stdout } = await execFileAsync(this.bin.ytdlpPath, args, {
      maxBuffer: 128 * 1024 * 1024,
      timeout: 120_000,
      env: this.env()
    })
    const raw = JSON.parse(stdout)
    const entries = Array.isArray(raw.entries) ? raw.entries : []
    return {
      title: raw.title ?? 'Playlist',
      entries: entries
        .map((e: any) => ({
          url: e.url ?? e.webpage_url ?? '',
          title: e.title ?? e.id ?? '',
          duration: e.duration ?? null
        }))
        .filter((e: any) => e.url)
    }
  }

  /**
   * Démarre un téléchargement. `clientIndex` sélectionne le client YouTube de secours.
   */
  start(
    opts: {
      url: string
      formatSelector: string
      outputTemplate: string
      mergeFormat?: string
      subtitleLang?: string | null
      clientIndex?: number
      cookieFile?: string | null
      userAgent?: string | null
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

    const clients = this.clients(opts.url)
    const client = clients[Math.min(opts.clientIndex ?? 0, clients.length - 1)] ?? ''

    const args = [
      '--newline',
      '--no-warnings',
      // --print implique --quiet (qui masque la progression) : --progress la réactive.
      '--progress',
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
      ...this.settingsArgs(Boolean(opts.cookieFile)),
      ...this.clientArgs(opts.url, client),
      '-o',
      opts.outputTemplate
    ]
    if (opts.mergeFormat) args.push('--merge-output-format', opts.mergeFormat)
    if (opts.subtitleLang) args.push('--write-subs', '--sub-langs', opts.subtitleLang, '--embed-subs')
    // Cookies + UA de la session navigateur (cohérence anti-blocage).
    if (opts.cookieFile) args.push('--cookies', opts.cookieFile)
    if (opts.userAgent) args.push('--user-agent', opts.userAgent)
    if (opts.extraArgs) args.push(...opts.extraArgs)
    args.push('--', opts.url)

    const child = spawn(this.bin.ytdlpPath, args, { windowsHide: true, env: this.env() })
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

    // Sur Windows, yt-dlp écrit stdout dans le codepage ANSI (cp1252), pas UTF-8.
    // Décoder en UTF-8 corromprait les accents du chemin final (é, à…) → fichier
    // introuvable. latin1 est mono-octet (pas de coupure de caractère entre chunks).
    const streamEncoding: BufferEncoding = process.platform === 'win32' ? 'latin1' : 'utf8'
    let outBuf = ''
    child.stdout.on('data', (d: Buffer) => {
      outBuf += d.toString(streamEncoding)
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
      // Traite une éventuelle dernière ligne stdout non terminée par \n
      // (sinon le chemin final DLFILE peut être perdu → filePath vide).
      const rest = outBuf.trim()
      if (rest) handleLine(rest)
      outBuf = ''
      if (signal) return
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
