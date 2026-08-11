import { spawn, execFile } from 'child_process'
import { promisify } from 'util'
import { StringDecoder } from 'node:string_decoder'
import { delimiter, dirname } from 'path'
import type { BinaryManager } from './BinaryManager'
import type { Settings } from './Settings'
import type { Logger } from './Logger'
import type { MediaFormat, MediaInfo, SubtitleTrack } from '../../shared/ipc'
import type { AudioFormat, MediaProfile } from '../../shared/formats'
import { buildAudioSelector, buildVideoSelector, isAudioOnlySelector } from '../../shared/formats'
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
  /** Résolue quand le process est réellement mort (close/error). */
  closed: Promise<void>
}

/** Limite Windows d'un chemin passé à ShellExecute (Ouvrir / Afficher le dossier). */
const MAX_PATH_WINDOWS = 260
/** Marge pour l'extension et les suffixes ajoutés par yt-dlp (.f137, .part, .ytdl). */
const MARGE_SUFFIXES = 20

/**
 * Valeur de --trim-filenames à passer à yt-dlp.
 *
 * POURQUOI : le template borne le titre à 200 OCTETS, ce qui frôle déjà 253
 * caractères avec le dossier par défaut. Au-delà de 260, Node lit le fichier
 * sans broncher mais ShellExecute refuse : l'utilisateur clique sur « Ouvrir »
 * et il ne se passe rien.
 *
 * Attention au comportement réel (vérifié en exécutant yt-dlp) : la limite
 * s'applique au CHEMIN COMPLET, dossier compris, et non au seul nom de fichier.
 * On passe donc le plafond global, pas la place restante.
 */
export function trimFilenamesFor(outputTemplate: string): number {
  const dir = dirname(outputTemplate)
  const plafond = MAX_PATH_WINDOWS - MARGE_SUFFIXES
  // Dossier de sortie déjà démesuré : mieux vaut dépasser 260 que de laisser
  // yt-dlp rogner dans le chemin du DOSSIER (il écrirait ailleurs, ou échouerait).
  return Math.max(dir.length + 40, plafond)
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
    private readonly settings: Settings,
    private readonly logger?: Logger
  ) {}

  /** Profil de sortie courant (défaut : compatible montage). */
  private profile(): MediaProfile {
    return this.settings.get('mediaProfile') === 'max' ? 'max' : 'compatible'
  }

  /** Conteneur audio demandé en mode compatible (défaut MP3, lisible par Audacity). */
  private audioFormat(): AudioFormat {
    return this.settings.get('audioFormat') === 'm4a' ? 'm4a' : 'mp3'
  }

  /**
   * Dernier rempart avant le lancement : contraint les codecs selon le profil.
   * L'UI construit déjà le bon sélecteur, mais tous les chemins d'entrée
   * (deep-link, capture navigateur, ancienne ligne rejouée) passent ici.
   */
  private applyCodecPolicy(selector: string, audioOnly: boolean, profile: MediaProfile): string {
    // Un sélecteur explicite (« 137+140 ») exprime un choix précis : on n'y touche pas.
    if (!/best|worst/i.test(selector)) return selector
    if (audioOnly) return buildAudioSelector(profile, /worst/i.test(selector) ? 'worst' : 'best')
    const height = Number(selector.match(/height<=(\d+)/)?.[1]) || null
    return buildVideoSelector(profile, height)
  }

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
      // L'analyse reste silencieuse (le JSON est la seule sortie utile), mais
      // l'encodage doit être forcé : sans lui yt-dlp encode en cp1252 avec
      // errors='ignore' et supprime purement et simplement ’ – € et emojis.
      '--encoding',
      'utf-8',
      '--no-warnings',
      '--no-playlist',
      ...this.settingsArgs(),
      ...this.clientArgs(url, client),
      '--',
      url
    ]
    this.logger?.command('yt-dlp/analyze', this.bin.ytdlpPath, args)
    try {
      const { stdout } = await execFileAsync(this.bin.ytdlpPath, args, {
        maxBuffer: 128 * 1024 * 1024,
        timeout: 120_000,
        encoding: 'utf8',
        env: this.env()
      })
      return this.normalize(JSON.parse(stdout), url)
    } catch (e) {
      const err = e as { stderr?: string; message?: string }
      this.logger?.error('yt-dlp/analyze', `${url} — ${err.stderr || err.message || 'échec'}`)
      throw e
    }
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
      '--encoding',
      'utf-8',
      '--no-warnings',
      ...this.settingsArgs(),
      '--',
      url
    ]
    this.logger?.command('yt-dlp/playlist', this.bin.ytdlpPath, args)
    const { stdout } = await execFileAsync(this.bin.ytdlpPath, args, {
      maxBuffer: 128 * 1024 * 1024,
      timeout: 120_000,
      encoding: 'utf8',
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
      /** Forcé par l'appelant ; sinon déduit du sélecteur. */
      audioOnly?: boolean
      subtitleLang?: string | null
      clientIndex?: number
      cookieFile?: string | null
      userAgent?: string | null
      extraArgs?: string[]
    },
    handlers: {
      onProgress?: (p: RawProgress) => void
      onFilePath?: (path: string) => void
      /** Nom de fichier visé, connu AVANT le téléchargement (nettoyage des résidus). */
      onTempPath?: (path: string) => void
      onDone?: () => void
      onError?: (message: string) => void
      /** Avertissements yt-dlp remontés même quand le code de sortie vaut 0. */
      onWarning?: (message: string) => void
    }
  ): RunningDownload {
    assertSafeUrl(opts.url)

    const clients = this.clients(opts.url)
    const client = clients[Math.min(opts.clientIndex ?? 0, clients.length - 1)] ?? ''

    const profile = this.profile()
    const audioOnly = opts.audioOnly ?? isAudioOnlySelector(opts.formatSelector)
    const selector = this.applyCodecPolicy(opts.formatSelector, audioOnly, profile)

    const args = [
      '--newline',
      // Pas de --no-warnings ici : c'est lui qui masquait « ffprobe not found »
      // et « Requested formats are incompatible for merge ».
      '--encoding',
      'utf-8',
      // --print implique --quiet (qui masque la progression) : --progress la réactive.
      '--progress',
      '--progress-template',
      PROGRESS_TEMPLATE,
      '--print',
      'after_move:DLFILE;%(filepath)s',
      // Nom visé avant téléchargement : c'est le préfixe des résidus (.part,
      // .ytdl, fragments .fNNN) à nettoyer si l'utilisateur annule.
      '--print',
      'before_dl:DLTEMP;%(filename)s',
      // Chemins trop longs : ShellExecute refuse au-delà de 260 caractères.
      '--trim-filenames',
      String(trimFilenamesFor(opts.outputTemplate)),
      '-f',
      selector,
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
    // Audio seul : sans extraction, yt-dlp écrit le flux natif Opus/WebM que ni
    // Audacity ni Vegas ne savent lire. --audio-quality 0 = meilleure qualité VBR.
    if (audioOnly && profile === 'compatible') {
      args.push('-x', '--audio-format', this.audioFormat(), '--audio-quality', '0')
    }
    if (opts.mergeFormat && !audioOnly) args.push('--merge-output-format', opts.mergeFormat)
    if (opts.subtitleLang) args.push('--write-subs', '--sub-langs', opts.subtitleLang, '--embed-subs')
    // Cookies + UA de la session navigateur (cohérence anti-blocage).
    if (opts.cookieFile) args.push('--cookies', opts.cookieFile)
    if (opts.userAgent) args.push('--user-agent', opts.userAgent)
    if (opts.extraArgs) args.push(...opts.extraArgs)
    args.push('--', opts.url)

    this.logger?.command('yt-dlp/download', this.bin.ytdlpPath, args)
    const child = spawn(this.bin.ytdlpPath, args, { windowsHide: true, env: this.env() })
    let stderrTail = ''
    const warnings: string[] = []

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
      } else if (line.startsWith('DLTEMP;')) {
        // 'NA' quand yt-dlp ne connaît pas encore le nom : rien à nettoyer.
        const temp = line.slice('DLTEMP;'.length).trim()
        if (temp && temp !== 'NA') handlers.onTempPath?.(temp)
      }
    }

    // Avec --encoding utf-8, yt-dlp écrit en UTF-8 sur les deux flux. Le
    // StringDecoder gère les caractères coupés entre deux chunks (l'ancien
    // décodage latin1 ne coïncidait avec cp1252 que sur 0xA0-0xFF : ’ – €
    // ressortaient mojibakés et le fichier devenait introuvable).
    const outDecoder = new StringDecoder('utf8')
    const errDecoder = new StringDecoder('utf8')
    const decode = (d: Buffer | string, dec: StringDecoder): string =>
      typeof d === 'string' ? d : dec.write(d)

    let outBuf = ''
    child.stdout.on('data', (d: Buffer) => {
      outBuf += decode(d, outDecoder)
      let i: number
      while ((i = outBuf.indexOf('\n')) >= 0) {
        handleLine(outBuf.slice(0, i).trim())
        outBuf = outBuf.slice(i + 1)
      }
    })
    child.stderr.on('data', (d: Buffer) => {
      const chunk = decode(d, errDecoder)
      stderrTail = (stderrTail + chunk).slice(-4000)
      for (const line of chunk.split('\n')) {
        const l = line.trim()
        if (l.startsWith('WARNING:') && !warnings.includes(l) && warnings.length < 20) {
          warnings.push(l)
        }
      }
    })

    // Mort effective du process : tant qu'il vit, Windows verrouille le .part
    // et tout nettoyage de résidu échouerait.
    let signalerFin: () => void = () => {}
    const closed = new Promise<void>((resolve) => (signalerFin = resolve))

    child.on('error', (err) => {
      this.logger?.error('yt-dlp/download', `${opts.url} — ${err.message}`)
      signalerFin()
      handlers.onError?.(err.message)
    })
    child.on('close', (code, signal) => {
      signalerFin()
      // Traite une éventuelle dernière ligne stdout non terminée par \n
      // (sinon le chemin final DLFILE peut être perdu → filePath vide).
      const rest = outBuf.trim()
      if (rest) handleLine(rest)
      outBuf = ''
      if (signal) return
      // Les avertissements sont remontés MÊME en code 0 : « Requested formats are
      // incompatible » n'est pas une erreur pour yt-dlp, mais produit un fichier
      // inexploitable pour l'utilisateur.
      if (warnings.length) {
        const message = warnings.join('\n')
        this.logger?.warn('yt-dlp/download', `${opts.url}\n${message}`)
        handlers.onWarning?.(message)
      }
      if (code === 0) {
        this.logger?.info('yt-dlp/download', `terminé (code 0) — ${opts.url}`)
        handlers.onDone?.()
      } else {
        this.logger?.error(
          'yt-dlp/download',
          `code ${code} — ${opts.url}\n${stderrTail.trim()}`
        )
        handlers.onError?.(stderrTail.trim() || `yt-dlp a quitté avec le code ${code}`)
      }
    })

    return {
      kill: () => {
        // Windows : yt-dlp.exe est un bundle PyInstaller qui relance le vrai
        // programme dans un PROCESS FILS. Tuer le seul parent laisse donc le
        // téléchargement continuer en orphelin (vérifié : le .part continue de
        // grossir, et l'événement 'close' n'arrive jamais puisque le fils tient
        // encore les tubes). taskkill /T tue l'arbre entier.
        const brutal = (): void => {
          try {
            child.kill('SIGKILL')
          } catch {
            /* déjà mort */
          }
        }
        if (process.platform === 'win32' && child.pid) {
          // Surtout pas de kill() en plus : tuer le parent d'abord casse la
          // filiation et taskkill ne retrouverait plus le fils à abattre.
          try {
            const tk = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
              windowsHide: true,
              stdio: 'ignore'
            })
            tk.on('error', brutal)
          } catch {
            brutal()
          }
        } else {
          brutal()
        }
      },
      closed
    }
  }
}
