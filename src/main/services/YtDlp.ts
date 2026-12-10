import { spawn, execFile } from 'child_process'
import type { ChildProcess } from 'child_process'
import { promisify } from 'util'
import { StringDecoder } from 'node:string_decoder'
import { delimiter, dirname } from 'path'
import type { BinaryManager } from './BinaryManager'
import type { Settings } from './Settings'
import type { Logger } from './Logger'
import type {
  BulkAnalyzeResult,
  MediaFormat,
  MediaInfo,
  PlaylistExpansion,
  SubtitleTrack
} from '../../shared/ipc'
import type { AudioFormat, MediaProfile } from '../../shared/formats'
import {
  buildAudioSelector,
  buildVideoSelector,
  isAudioOnlySelector,
  needsH264Transcode,
  supportsEmbeddedThumbnail
} from '../../shared/formats'
import { detectH264Encoder, h264EncoderArgs } from './h264Encoder'
import { YtDlpError, isRetriable, isYoutube, toYtDlpError, userMessage } from './errors'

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
// Les deux derniers champs (fragments) sont en fin de ligne : un yt-dlp qui ne
// les renseigne pas écrit « NA », et l'ordre des champs historiques ne bouge pas.
const PROGRESS_TEMPLATE =
  'download:DLPROG;%(progress.status)s;%(progress.downloaded_bytes)s;%(progress.total_bytes)s;%(progress.total_bytes_estimate)s;%(progress.speed)s;%(progress.eta)s;%(progress.fragment_index)s;%(progress.fragment_count)s'

function num(v: string | undefined): number | null {
  if (v === undefined || v === 'NA' || v === 'None' || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) && n >= 0 ? n : null
}

/**
 * Décode une ligne DLPROG. Renvoie null si elle est inexploitable.
 *
 * POURQUOI l'estimation par fragments : en HLS/DASH, yt-dlp ne connaît souvent
 * ni la taille ni même une estimation. Sans total, la barre restait figée tout
 * le long du téléchargement. « n fragments sur N » donne une taille plausible.
 */
function parseProgress(line: string): RawProgress | null {
  const [, status, dl, total, estimate, speed, eta, fragIndex, fragCount] = line.split(';')
  if (status === undefined) return null
  const downloadedBytes = num(dl) ?? 0
  let totalBytes = num(total) ?? num(estimate)
  if (totalBytes === null) {
    const i = num(fragIndex)
    const n = num(fragCount)
    if (i && n && downloadedBytes > 0) totalBytes = (downloadedBytes * n) / Math.min(i, n)
  }
  return {
    status: status || 'downloading',
    downloadedBytes,
    // L'estimation de yt-dlp est un flottant : un total en octets reste entier.
    totalBytes: totalBytes === null ? null : Math.round(totalBytes),
    speed: num(speed),
    eta: num(eta)
  }
}

/**
 * Tue un process yt-dlp ET sa descendance.
 *
 * Windows : yt-dlp.exe est un bundle PyInstaller qui relance le vrai programme
 * dans un PROCESS FILS. Tuer le seul parent laisse donc le téléchargement
 * continuer en orphelin (vérifié : le .part continue de grossir, et l'événement
 * 'close' n'arrive jamais puisque le fils tient encore les tubes). taskkill /T
 * tue l'arbre entier.
 */
function killTree(child: ChildProcess): void {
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
}

/** Délai d'une analyse (un client YouTube) et d'une expansion de playlist. */
const ANALYZE_TIMEOUT_MS = 120_000
const PLAYLIST_TIMEOUT_MS = 180_000
/** Analyses simultanées du mode « en masse ». */
const BULK_CONCURRENCY = 4

/** Options d'une analyse : `signal` permet à l'appelant de l'interrompre. */
export interface AnalyzeOptions {
  signal?: AbortSignal
}

/** Post-traitements de confort : ils ne doivent jamais coûter un téléchargement. */
type Confort = 'thumbnail' | 'sponsorblock'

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
export const YT_CLIENT_FALLBACK = ['', 'web_embedded', 'tv,mweb', 'android_vr,web_safari']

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
    // Avec une limite de débit, pas de fragments parallèles : --limit-rate
    // s'applique à chaque connexion, N fragments multiplieraient le plafond.
    if (frags && frags > 1 && !this.speedLimitKbps()) {
      args.push('--concurrent-fragments', String(frags))
    }
    return args
  }

  /** Limite de débit en Kio/s ; 0 = illimité (valeur absente ou invalide comprise). */
  private speedLimitKbps(): number {
    const v = Number(this.settings.get('speedLimitKbps'))
    if (!Number.isFinite(v) || v <= 0) return 0
    return Math.max(1, Math.min(Math.floor(v), 10_000_000))
  }

  /**
   * Lance yt-dlp pour récupérer un JSON. S'il meurt au démarrage (exe abîmé),
   * on le répare (la somme publiée dit s'il diffère) et on réessaie une fois.
   */
  private async runJson(
    scope: string,
    url: string,
    args: string[],
    timeoutMs: number,
    signal?: AbortSignal
  ): Promise<any> {
    try {
      return await this.execJson(scope, url, args, timeoutMs, signal)
    } catch (e) {
      if (!(e instanceof YtDlpError) || e.kind !== 'crash' || signal?.aborted) throw e
      await this.bin
        .updateYtdlp(undefined, this.settings.get('ytdlpChannel'))
        .catch((err) => this.logger?.warn(scope, `réparation de yt-dlp impossible : ${err}`))
      return this.execJson(scope, url, args, timeoutMs, signal)
    }
  }

  /**
   * Une exécution de yt-dlp, dont la sortie est un JSON rendu parsé.
   *
   * POURQUOI ne pas s'en remettre au `timeout` d'execFile : il ne tue que le
   * parent PyInstaller, le vrai yt-dlp continuerait en orphelin. On tue donc
   * l'arbre nous-mêmes ; le timeout natif ne reste qu'en filet de sécurité.
   * Toute erreur ressort classée et en français (YtDlpError).
   */
  private async execJson(
    scope: string,
    url: string,
    args: string[],
    timeoutMs: number,
    signal?: AbortSignal
  ): Promise<any> {
    if (signal?.aborted) throw new YtDlpError('unknown', 'Analyse annulée.')
    this.logger?.command(scope, this.bin.ytdlpPath, args)

    const release = this.bin.acquireYtdlp()
    const promise = execFileAsync(this.bin.ytdlpPath, args, {
      maxBuffer: 128 * 1024 * 1024,
      timeout: timeoutMs + 10_000,
      encoding: 'utf8',
      windowsHide: true,
      env: this.env()
    })
    const child = (promise as { child?: ChildProcess }).child
    let cause: 'timeout' | 'abort' | null = null
    const stop = (pourquoi: 'timeout' | 'abort'): void => {
      cause ??= pourquoi
      if (child) killTree(child)
    }
    const timer = setTimeout(() => stop('timeout'), timeoutMs)
    const onAbort = (): void => stop('abort')
    signal?.addEventListener('abort', onAbort, { once: true })

    let stdout: string
    try {
      ;({ stdout } = await promise)
    } catch (e) {
      const err = e as { stderr?: string; message?: string; code?: unknown; killed?: boolean }
      if (cause === 'abort') throw new YtDlpError('unknown', 'Analyse annulée.')
      this.logger?.error(scope, `${url} — ${err.stderr || err.message || 'échec'}`)
      if (cause === 'timeout' || err.killed) {
        throw new YtDlpError('timeout', userMessage('timeout', ''))
      }
      if (err.code === 'ENOENT') throw new YtDlpError('binary', userMessage('binary', ''))
      throw toYtDlpError(err.stderr || err.message || '')
    } finally {
      release()
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    try {
      return JSON.parse(stdout)
    } catch {
      this.logger?.error(scope, `${url} — JSON illisible (${stdout.length} caractères)`)
      throw new YtDlpError('unknown', 'Réponse de yt-dlp illisible. Réessaie, ou mets yt-dlp à jour.')
    }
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
  async analyze(url: string, options: AnalyzeOptions = {}): Promise<MediaInfo> {
    assertSafeUrl(url)
    // Choix de l'encodeur H.264 (carte graphique ou logiciel) préparé pendant
    // l'analyse : il sera prêt si l'utilisateur demande ensuite du 1440p / 4K.
    void detectH264Encoder(this.bin.ffmpegPath, (nom) =>
      this.logger?.info('ffmpeg', `encodeur H.264 retenu pour les conversions : ${nom}`)
    )
    const clients = this.clients(url)
    let lastErr: unknown
    for (const client of clients) {
      try {
        return await this.runAnalyze(url, client, options.signal)
      } catch (e) {
        lastErr = e
        // Un autre client ne change rien à une vidéo privée, une URL non
        // supportée ou un délai dépassé : inutile de faire attendre trois fois.
        if (!(e instanceof YtDlpError) || !isRetriable(e.kind) || options.signal?.aborted) break
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('Analyse impossible')
  }

  private async runAnalyze(url: string, client: string, signal?: AbortSignal): Promise<MediaInfo> {
    const args = [
      '--dump-single-json',
      // Une URL de playlist pure serait sinon extraite vidéo par vidéo (des
      // minutes, puis le délai). Sans effet sur une vidéo seule.
      '--flat-playlist',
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
    const raw = await this.runJson('yt-dlp/analyze', url, args, ANALYZE_TIMEOUT_MS, signal)
    return this.normalize(raw ?? {}, url)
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

    // YouTube annonce toujours « maxresdefault », absent des vieilles vidéos : le
    // serveur renvoie alors une vignette grise « … ». mqdefault (16:9) existe
    // pour toutes les vidéos et suffit aux miniatures de l'interface.
    const youtubeId =
      /^youtube$/i.test(String(raw.extractor_key ?? '')) && /^[\w-]{11}$/.test(String(raw.id ?? ''))
        ? String(raw.id)
        : null
    const bestThumb = youtubeId
      ? `https://i.ytimg.com/vi/${youtubeId}/mqdefault.jpg`
      : Array.isArray(raw.thumbnails) && raw.thumbnails.length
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
        ? // yt-dlp laisse un `null` à la place d'une vidéo indisponible.
          (Array.isArray(raw.entries) ? raw.entries : []).filter(Boolean).map((e: any) => ({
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

  /**
   * Analyse une liste d'URL avec une concurrence bornée (mode bulk).
   * Les résultats gardent l'ordre et la longueur de la liste reçue.
   */
  async analyzeMany(
    urls: string[],
    onResult?: (r: BulkAnalyzeResult) => void,
    options: AnalyzeOptions = {}
  ): Promise<BulkAnalyzeResult[]> {
    // La liste vient du renderer : on ne suppose rien de sa forme.
    const list: string[] = Array.isArray(urls) ? urls : []
    const results: BulkAnalyzeResult[] = new Array(list.length)
    // Une même URL collée deux fois n'est analysée qu'une fois.
    const enCours = new Map<string, Promise<MediaInfo>>()
    const analyseUnique = (url: string): Promise<MediaInfo> => {
      let p = enCours.get(url)
      if (!p) {
        p = this.analyze(url, options)
        enCours.set(url, p)
      }
      return p
    }
    let cursor = 0
    const worker = async (): Promise<void> => {
      while (cursor < list.length) {
        const i = cursor++
        const url = list[i]
        let res: BulkAnalyzeResult
        try {
          if (options.signal?.aborted) throw new Error('Analyse annulée.')
          const info = await analyseUnique(url)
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
            url: typeof url === 'string' ? url : '',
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
    const pool = Array.from({ length: Math.min(BULK_CONCURRENCY, list.length) }, () => worker())
    await Promise.all(pool)
    return results
  }

  /** Développe une playlist en liste d'URL (mode flat, rapide). */
  async expandPlaylist(url: string, options: AnalyzeOptions = {}): Promise<PlaylistExpansion> {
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
    const raw =
      (await this.runJson('yt-dlp/playlist', url, args, PLAYLIST_TIMEOUT_MS, options.signal)) ?? {}
    // yt-dlp laisse un `null` à la place d'une vidéo indisponible.
    const entries = (Array.isArray(raw.entries) ? raw.entries : []).filter(Boolean)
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
      /** Extrait « début-fin » en secondes (validé en amont) ; null = tout. */
      section?: string | null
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
      /** Hauteur (px) du format vidéo retenu par yt-dlp, avant le téléchargement. */
      onResolution?: (height: number) => void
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

    // Conteneur final quand il est CONNU d'avance : audio extrait (mp3/m4a) ou
    // vidéo fusionnée. Audio natif du profil « max » : inconnu, donc null.
    const container = audioOnly
      ? profile === 'compatible'
        ? this.audioFormat()
        : null
      : (opts.mergeFormat ?? null)
    const confort = new Set<Confort>()
    if (this.settings.get('embedThumbnail') && supportsEmbeddedThumbnail(container)) {
      confort.add('thumbnail')
    }
    // SponsorBlock ne connaît que YouTube : ailleurs l'option n'apporte rien.
    if (this.settings.get('sponsorBlockRemove') && isYoutube(opts.url)) confort.add('sponsorblock')
    const limite = this.speedLimitKbps()

    const base = [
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
      // Hauteur du format réellement retenu : un client de secours peut ne
      // proposer que du 360p, et le sélecteur s'en contente sans rien dire.
      '--print',
      'before_dl:DLRES;%(height)s',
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
      // Sans pause, les 10 essais partent dans la même seconde : une micro-coupure
      // Wi-Fi les épuisait tous. Attente croissante, plafonnée.
      '--retry-sleep',
      'exp=1:20',
      '--retry-sleep',
      'fragment:exp=1:10',
      ...this.settingsArgs(Boolean(opts.cookieFile)),
      ...this.clientArgs(opts.url, client),
      '-o',
      opts.outputTemplate
    ]
    // Audio seul : sans extraction, yt-dlp écrit le flux natif Opus/WebM que ni
    // Audacity ni Vegas ne savent lire. --audio-quality 0 = meilleure qualité VBR.
    if (audioOnly && profile === 'compatible') {
      base.push('-x', '--audio-format', this.audioFormat(), '--audio-quality', '0')
    }
    // 1440p / 4K en profil compatible : le flux est du VP9/AV1. On fusionne en
    // mkv (qui accepte tout), puis yt-dlp convertit en H.264 + AAC dans le
    // conteneur choisi. Sans cette conversion, le fichier « .mp4 » obtenu serait
    // refusé par Vegas.
    const hauteur = Number(selector.match(/height<=(\d+)/)?.[1]) || null
    const conversion = !audioOnly && needsH264Transcode(profile, hauteur)
    if (conversion) {
      const cible = opts.mergeFormat === 'mkv' ? 'mkv' : 'mp4'
      base.push(
        '--merge-output-format',
        'mkv',
        '--recode-video',
        cible,
        '--postprocessor-args',
        `VideoConvertor:${[...h264EncoderArgs(), '-c:a', 'aac', '-b:a', '192k'].join(' ')}`
      )
    } else if (opts.mergeFormat && !audioOnly) {
      base.push('--merge-output-format', opts.mergeFormat)
    }
    if (opts.subtitleLang) base.push('--write-subs', '--sub-langs', opts.subtitleLang, '--embed-subs')
    // Extrait : ffmpeg copie les flux sans réencoder (coupe au plus près d'une
    // image-clé, 2 s sur Twitch). --force-keyframes-at-cuts réencoderait tout.
    if (opts.section && /^\d+(?:\.\d+)?-\d+(?:\.\d+)?$/.test(opts.section)) {
      base.push('--download-sections', `*${opts.section}`)
    }
    if (limite) base.push('--limit-rate', `${limite}K`)
    if (this.settings.get('embedMetadata')) base.push('--embed-metadata')
    // Cookies + UA de la session navigateur (cohérence anti-blocage).
    if (opts.cookieFile) base.push('--cookies', opts.cookieFile)
    if (opts.userAgent) base.push('--user-agent', opts.userAgent)

    /** Arguments complets, selon les post-traitements de confort encore actifs. */
    const buildArgs = (): string[] => {
      const args = [...base]
      // jpg : les miniatures YouTube sont en WebP, que ni l'Explorateur ni la
      // plupart des lecteurs n'affichent comme pochette.
      if (confort.has('thumbnail')) args.push('--embed-thumbnail', '--convert-thumbnails', 'jpg')
      if (confort.has('sponsorblock')) args.push('--sponsorblock-remove', 'sponsor')
      if (opts.extraArgs) args.push(...opts.extraArgs)
      args.push('--', opts.url)
      return args
    }

    const handleLine = (line: string): void => {
      if (line.startsWith(PROGRESS_PREFIX)) {
        const p = parseProgress(line)
        if (p) handlers.onProgress?.(p)
      } else if (line.startsWith('DLFILE;')) {
        handlers.onFilePath?.(line.slice('DLFILE;'.length).trim())
      } else if (line.startsWith('DLRES;')) {
        const h = Number(line.slice('DLRES;'.length).trim())
        if (Number.isFinite(h) && h > 0) handlers.onResolution?.(h)
      } else if (line.startsWith('DLTEMP;')) {
        // 'NA' quand yt-dlp ne connaît pas encore le nom : rien à nettoyer.
        const temp = line.slice('DLTEMP;'.length).trim()
        if (temp && temp !== 'NA') handlers.onTempPath?.(temp)
      }
    }

    // Mort effective du process : tant qu'il vit, Windows verrouille le .part
    // et tout nettoyage de résidu échouerait.
    let signalerFin: () => void = () => {}
    const closed = new Promise<void>((resolve) => (signalerFin = resolve))
    // Tenu sur toute la durée du job, relance sans option de confort comprise.
    void closed.then(this.bin.acquireYtdlp())

    let child: ChildProcess | null = null
    /** kill() demandé : plus aucun handler ne doit partir (voir le retour). */
    let tue = false
    /** Issue déjà signalée : un échec de spawn émet 'error' PUIS 'close'. */
    let fini = false

    const lancer = (): void => {
      const args = buildArgs()
      this.logger?.command('yt-dlp/download', this.bin.ytdlpPath, args)
      const proc = spawn(this.bin.ytdlpPath, args, { windowsHide: true, env: this.env() })
      child = proc
      let stderrTail = ''
      const warnings: string[] = []

      // Avec --encoding utf-8, yt-dlp écrit en UTF-8 sur les deux flux. Le
      // StringDecoder gère les caractères coupés entre deux chunks (l'ancien
      // décodage latin1 ne coïncidait avec cp1252 que sur 0xA0-0xFF : ’ – €
      // ressortaient mojibakés et le fichier devenait introuvable).
      const outDecoder = new StringDecoder('utf8')
      const errDecoder = new StringDecoder('utf8')
      const decode = (d: Buffer | string, dec: StringDecoder): string =>
        typeof d === 'string' ? d : dec.write(d)

      let outBuf = ''
      proc.stdout.on('data', (d: Buffer) => {
        outBuf += decode(d, outDecoder)
        let i: number
        while ((i = outBuf.indexOf('\n')) >= 0) {
          handleLine(outBuf.slice(0, i).trim())
          outBuf = outBuf.slice(i + 1)
        }
      })

      const noteWarning = (line: string): void => {
        const l = line.trim()
        if (l.startsWith('WARNING:') && !warnings.includes(l) && warnings.length < 20) {
          warnings.push(l)
        }
      }
      // Découpage par LIGNES et non par chunks : un avertissement à cheval sur
      // deux chunks était enregistré tronqué.
      let errBuf = ''
      proc.stderr.on('data', (d: Buffer) => {
        const chunk = decode(d, errDecoder)
        stderrTail = (stderrTail + chunk).slice(-4000)
        errBuf += chunk
        let i: number
        while ((i = errBuf.indexOf('\n')) >= 0) {
          noteWarning(errBuf.slice(0, i))
          errBuf = errBuf.slice(i + 1)
        }
      })

      proc.on('error', (err) => {
        if (fini) return
        fini = true
        this.logger?.error('yt-dlp/download', `${opts.url} — ${err.message}`)
        signalerFin()
        if (!tue) handlers.onError?.(err.message)
      })
      proc.on('close', (code, signal) => {
        // Traite une éventuelle dernière ligne stdout non terminée par \n
        // (sinon le chemin final DLFILE peut être perdu → filePath vide).
        const rest = outBuf.trim()
        if (rest) handleLine(rest)
        outBuf = ''
        noteWarning(errBuf)
        errBuf = ''
        if (fini) return
        if (signal || tue) {
          fini = true
          signalerFin()
          return
        }

        // Pochette ou SponsorBlock en échec (miniature illisible, API en panne) :
        // le média, lui, est bon. On relance UNE fois sans l'option fautive ;
        // -c reprend ce qui est déjà sur le disque.
        if (code !== 0) {
          const erreurs = stderrTail
            .split('\n')
            .filter((l) => l.trim().startsWith('ERROR:'))
            .join('\n')
          const fautif: Confort | null =
            confort.has('sponsorblock') && /sponsorblock/i.test(erreurs)
              ? 'sponsorblock'
              : confort.has('thumbnail') && /thumbnail|postprocessing|conversion failed/i.test(erreurs)
                ? 'thumbnail'
                : null
          if (fautif) {
            confort.delete(fautif)
            const message = `Option « ${fautif} » abandonnée après échec, nouvelle tentative sans elle.\n${erreurs}`
            this.logger?.warn('yt-dlp/download', `${opts.url}\n${message}`)
            handlers.onWarning?.(message)
            lancer()
            return
          }
        }

        fini = true
        signalerFin()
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
    }
    try {
      lancer()
    } catch (e) {
      signalerFin()
      throw e
    }

    return {
      kill: () => {
        // Après un kill, plus aucun onDone/onError : sous Windows, taskkill fait
        // sortir yt-dlp en code 1 SANS signal, ce qui remontait comme un échec.
        // Une pause suivie d'une reprise rapide voyait alors la file traiter
        // cette « erreur » comme celle du nouveau process, et le relancer en
        // double sur le même fichier.
        tue = true
        if (child) killTree(child)
      },
      closed
    }
  }
}
