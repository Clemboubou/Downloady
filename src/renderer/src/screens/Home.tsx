import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Check, ChevronDown, Film, Loader2, Music, Trash2, X } from 'lucide-react'
import { Button } from '@components/ui/button'
import { cn, formatBytes, formatDuration, ipcErrorMessage } from '@lib/utils'
import { useDownloads } from '../stores/useDownloads'
import { useSettings } from '../stores/useSettings'
import { useUI } from '../stores/useUI'
import { BulkPanel } from './BulkPanel'
import { PlaylistCard, type PlaylistData } from './PlaylistCard'
import {
  analyzeErrorMessage,
  fieldClass,
  hasPlaylistParam,
  isPlaylistUrl,
  linkClass,
  normalizeUrl,
  readClipboard,
  segmentClass,
  segmentedClass
} from './homeTools'
import type { DownloadRequest, MediaFormat, MediaInfo } from '../../../shared/ipc'
import type { AudioFormat, MediaProfile, VideoContainer } from '../../../shared/formats'
import {
  buildAudioSelector,
  buildVideoSelector,
  expectedExt,
  isH264Codec,
  needsH264Transcode
} from '../../../shared/formats'
import { buildSection } from '../../../shared/section'

type Kind = 'video' | 'audio'

interface FormatSummary {
  /** Hauteurs réellement atteignables avec le profil, décroissantes. */
  heights: number[]
  /** Hauteur livrée par « Auto » : la meilleure sans conversion. */
  autoHeight: number | null
  /** Taille estimée (vidéo + audio) pour une hauteur ; null = meilleure. */
  videoSize: (height: number | null) => number | null
  audioSize: number | null
  /** Aucun flux vidéo (SoundCloud, podcast…) : le bouton « Vidéo » n'a pas de sens. */
  audioOnly: boolean
}

const isVideo = (f: MediaFormat): boolean => f.kind === 'video' || f.kind === 'progressive'

/**
 * Résume les formats pour l'affichage, en suivant la même logique que les
 * sélecteurs de shared/formats.
 *
 * POURQUOI : en profil « compatible », le sélecteur exige du H.264. Proposer
 * « 2160p » quand seul le VP9 monte aussi haut livrait en réalité du 1080p ;
 * on ne liste donc que les hauteurs existant en H.264 (toutes, à défaut).
 */
function summarize(info: MediaInfo, profile: MediaProfile): FormatSummary {
  const videos = info.formats.filter(isVideo)
  const avc = videos.filter((f) => isH264Codec(f.vcodec))
  const pool = profile === 'compatible' && avc.length > 0 ? avc : videos

  const audios = info.formats.filter((f) => f.kind === 'audio')
  const m4a = audios.filter((f) => f.ext === 'm4a')
  const audioPool = profile === 'compatible' && m4a.length > 0 ? m4a : audios
  const bestAudio = [...audioPool].sort(
    (a, b) => (b.abr ?? b.tbr ?? 0) - (a.abr ?? a.tbr ?? 0)
  )[0]
  const audioSize = bestAudio?.filesize ?? null

  const hauteursDe = (list: MediaFormat[]): number[] =>
    [...new Set(list.flatMap((f) => (f.height ? [f.height] : [])))].sort((a, b) => b - a)
  const autoHeight = hauteursDe(pool)[0] ?? null
  // 1440p / 4K n'existent qu'en VP9/AV1 : proposés quand même en profil
  // compatible, le moteur les convertit en H.264 après téléchargement.
  const heights = hauteursDe(
    profile === 'compatible'
      ? [...pool, ...videos.filter((f) => needsH264Transcode(profile, f.height))]
      : pool
  )

  const videoSize = (height: number | null): number | null => {
    const h = height ?? autoHeight
    if (!h) return null
    // Après conversion la taille finale dépend de l'encodeur : pas d'estimation.
    if (needsH264Transcode(profile, h)) return null
    const best = pool
      .filter((f) => f.height === h)
      .sort((a, b) => (b.tbr ?? 0) - (a.tbr ?? 0))[0]
    if (!best?.filesize) return null
    // Un flux vidéo seul sera fusionné avec la piste audio.
    return best.kind === 'video' ? best.filesize + (audioSize ?? 0) : best.filesize
  }

  return {
    heights,
    autoHeight,
    videoSize,
    audioSize,
    audioOnly: videos.length === 0 && audios.length > 0
  }
}

/* ── Historique court des dernières analyses (confort, effaçable) ── */

interface Recent {
  url: string
  title: string
}

const RECENT_KEY = 'downloady.home.recent'
const RECENT_MAX = 5

function loadRecent(): Recent[] {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]')
    if (!Array.isArray(raw)) return []
    return raw
      .filter(
        (r): r is Recent =>
          typeof r?.url === 'string' && typeof r?.title === 'string' && normalizeUrl(r.url) !== null
      )
      .slice(0, RECENT_MAX)
  } catch {
    return []
  }
}

function saveRecent(list: Recent[]): void {
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(list))
  } catch {
    /* stockage indisponible : l'historique n'est qu'un confort */
  }
}

/**
 * Dernière analyse, gardée hors du composant : l'accueil est démonté à chaque
 * changement d'écran, et un aller-retour vers « Téléchargements » faisait
 * perdre le résultat (il fallait recoller et réanalyser).
 */
let lastSession: { url: string; info: MediaInfo | null; playlist: PlaylistData | null } | null =
  null

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return url
  }
}

export function Home(): React.JSX.Element {
  const { t } = useTranslation('home')
  const [url, setUrl] = useState(lastSession?.url ?? '')
  /** URL du résultat affiché (le champ, lui, peut avoir été modifié depuis). */
  const [sourceUrl, setSourceUrl] = useState(lastSession?.url ?? '')
  const [invalid, setInvalid] = useState(false)
  const [analyzing, setAnalyzing] = useState(false)
  const [info, setInfo] = useState<MediaInfo | null>(lastSession?.info ?? null)
  const [playlist, setPlaylist] = useState<PlaylistData | null>(lastSession?.playlist ?? null)
  /** null = pas d'erreur ; '' = erreur sans détail exploitable. */
  const [error, setError] = useState<string | null>(null)
  const [height, setHeight] = useState<number | null>(null)
  const [subtitle, setSubtitle] = useState<string>('')
  /** Extrait demandé (saisie libre « 1:02:03 ») ; vide = depuis le début / jusqu'à la fin. */
  const [cutStart, setCutStart] = useState('')
  const [cutEnd, setCutEnd] = useState('')
  const [showOptions, setShowOptions] = useState(false)
  const [busy, setBusy] = useState<Kind | null>(null)
  const [added, setAdded] = useState(false)
  const [downloadError, setDownloadError] = useState<string | null>(null)
  const [thumbFailed, setThumbFailed] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [recent, setRecent] = useState<Recent[]>(loadRecent)
  const [mode, setMode] = useState<'single' | 'bulk'>('single')
  const inputRef = useRef<HTMLInputElement>(null)
  /** Numéro de l'analyse en cours : une réponse d'un autre numéro est périmée. */
  const runId = useRef(0)
  /** Dernière URL soumise, pour « Réessayer ». */
  const lastTarget = useRef<{ raw: string; wholePlaylist: boolean } | null>(null)
  const start = useDownloads((s) => s.start)
  const settings = useSettings((s) => s.data)
  const loadSettings = useSettings((s) => s.load)
  const setScreen = useUI((s) => s.setScreen)
  const pendingExtractUrl = useUI((s) => s.pendingExtractUrl)
  const setPendingExtractUrl = useUI((s) => s.setPendingExtractUrl)

  // Les sélecteurs dépendent du profil de sortie : il faut les réglages.
  useEffect(() => {
    if (!settings) void loadSettings()
  }, [settings, loadSettings])

  // Deep-link : préremplit et lance l'analyse automatiquement.
  useEffect(() => {
    if (pendingExtractUrl) {
      setMode('single')
      setPendingExtractUrl(null)
      void analyzeUrl(pendingExtractUrl)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingExtractUrl])

  // Une réponse arrivant après le démontage ne doit plus rien écrire : autant
  // arrêter yt-dlp, son résultat serait jeté.
  useEffect(
    () => () => {
      runId.current++
      void window.downloady.extract.cancel()
    },
    []
  )

  const remember = (entry: Recent): void => {
    setRecent((prev) => {
      const next = [entry, ...prev.filter((r) => r.url !== entry.url)].slice(0, RECENT_MAX)
      saveRecent(next)
      return next
    })
  }

  const analyzeUrl = async (raw: string, wholePlaylist = false): Promise<void> => {
    if (!raw.trim()) return
    const target = normalizeUrl(raw)
    setUrl(target ?? raw.trim())
    if (!target) {
      setInvalid(true)
      return
    }
    // Une nouvelle analyse remplace la précédente : celle-ci ne sert plus à rien.
    if (analyzing) void window.downloady.extract.cancel('home')
    const id = ++runId.current
    lastTarget.current = { raw: target, wholePlaylist }
    lastSession = null
    setInvalid(false)
    setAnalyzing(true)
    setError(null)
    setInfo(null)
    setPlaylist(null)
    setAdded(false)
    setDownloadError(null)
    setThumbFailed(false)
    try {
      // Une playlist passe par le mode « flat » : l'analyse complète extrait
      // chaque vidéo une à une et dépasse le délai dès quelques dizaines d'entrées.
      let found: MediaInfo | null = null
      let list: PlaylistData | null = null
      if (wholePlaylist || isPlaylistUrl(target)) {
        list = await window.downloady.extract.expandPlaylist(target)
      } else {
        found = await window.downloady.extract.analyze(target)
        if (found.isPlaylist) {
          const title = found.title
          found = null
          try {
            list = await window.downloady.extract.expandPlaylist(target)
          } catch {
            list = { title, entries: [] }
          }
        }
      }
      if (id !== runId.current) return
      if (list) {
        if (!list.entries.some((e) => normalizeUrl(e.url))) throw new Error(t('playlist_empty'))
        setPlaylist(list)
      } else if (found) {
        setInfo(found)
        setHeight(null)
        setSubtitle('')
        setCutStart('')
        setCutEnd('')
        // Une VOD Twitch dure des heures : le choix de l'extrait est montré d'emblée.
        setShowOptions(found.extractor === 'TwitchVod')
      }
      setSourceUrl(target)
      lastSession = { url: target, info: found, playlist: list }
      remember({ url: target, title: (list?.title ?? found?.title ?? target).slice(0, 200) })
    } catch (e) {
      if (id !== runId.current) return
      // Le détail vient de yt-dlp (« Video unavailable », « Sign in to confirm
      // your age »…) : c'est la seule information exploitable par l'utilisateur.
      setError(analyzeErrorMessage(e))
    } finally {
      if (id === runId.current) setAnalyzing(false)
    }
  }

  /** Arrête yt-dlp côté main ; son rejet (« Analyse annulée ») est ignoré ici. */
  const cancel = (): void => {
    runId.current++
    setAnalyzing(false)
    void window.downloady.extract.cancel('home')
  }

  const clear = (): void => {
    cancel()
    lastSession = null
    setUrl('')
    setInvalid(false)
    setError(null)
    setInfo(null)
    setPlaylist(null)
    setAdded(false)
    setDownloadError(null)
    inputRef.current?.focus()
  }

  const paste = async (): Promise<void> => {
    const text = (await readClipboard()).trim()
    if (!text) {
      useUI.getState().notify(t('clipboard_empty'), 'info')
      inputRef.current?.focus()
      return
    }
    // Premier lien du presse-papiers : un collage multi-lignes relève du mode en masse.
    const first = text.split(/\r?\n/)[0]
    void analyzeUrl(first)
  }

  // Coller un lien valide dans un champ vide (ou entièrement sélectionné) lance
  // l'analyse : c'est le geste principal de l'app, autant éviter le second clic.
  const onPaste = (e: React.ClipboardEvent<HTMLInputElement>): void => {
    const el = e.currentTarget
    const replacesAll = el.selectionStart === 0 && el.selectionEnd === el.value.length
    const candidate = normalizeUrl(e.clipboardData.getData('text'))
    if (candidate && replacesAll) {
      e.preventDefault()
      void analyzeUrl(candidate)
    }
  }

  const onDrop = (e: React.DragEvent): void => {
    setDragging(false)
    if (mode !== 'single') return
    // Toujours neutralisé : sans cela, un fichier lâché sur la fenêtre la ferait naviguer.
    e.preventDefault()
    const data = e.dataTransfer.getData('text/uri-list') || e.dataTransfer.getData('text/plain')
    const first = data.split(/\r?\n/).find((l) => l.trim() && !l.startsWith('#'))
    if (!first) return
    void analyzeUrl(first)
  }

  const profile: MediaProfile = settings?.mediaProfile ?? 'compatible'
  const audioFormat: AudioFormat = settings?.audioFormat ?? 'mp3'
  const container: VideoContainer = settings?.videoContainer ?? 'mp4'
  const summary = info ? summarize(info, profile) : null

  const download = async (kind: Kind): Promise<void> => {
    if (!info || busy) return
    const section = buildSection(cutStart, cutEnd, info.duration)
    if (section === undefined) {
      setShowOptions(true)
      setDownloadError(t('section_invalid'))
      return
    }
    const req: DownloadRequest = {
      url: info.webpageUrl,
      title: info.title,
      thumbnail: info.thumbnail,
      formatSelector:
        kind === 'audio' ? buildAudioSelector(profile) : buildVideoSelector(profile, height),
      ext: expectedExt(kind, profile, audioFormat, container),
      actionType: kind,
      subtitleLang: subtitle || null,
      section
    }
    setBusy(kind)
    setDownloadError(null)
    try {
      await start(req)
    } catch (e) {
      setAdded(false)
      setDownloadError(t('download_failed', { message: ipcErrorMessage(e) }))
      return
    } finally {
      setBusy(null)
    }
    // On reste sur l'accueil (enchaîner un autre lien, ou prendre aussi
    // l'audio) ; la file est à un clic.
    setAdded(true)
    useUI.getState().notify(t('added_toast', { title: info.title }), 'success')
  }

  /** Ce que produira le bouton : `mp4 · 1080p · ≈ 120 Mo`. */
  const outputDetail = (kind: Kind): string => {
    const ext = expectedExt(kind, profile, audioFormat, container)
    // La taille estimée vaut pour le média entier : sans objet pour un extrait.
    const size = cutStart.trim() || cutEnd.trim()
      ? null
      : kind === 'audio'
        ? summary?.audioSize
        : summary?.videoSize(height)
    const shownHeight = kind === 'video' ? (height ?? summary?.autoHeight) : null
    return [
      ext === 'auto' ? t('ext_native') : ext,
      shownHeight ? `${shownHeight}p` : null,
      size ? t('size_estimate', { size: formatBytes(size) }) : null
    ]
      .filter(Boolean)
      .join(' · ')
  }

  const actionButton = (kind: Kind, primary: boolean): React.JSX.Element => (
    <Button
      key={kind}
      variant={primary ? 'default' : 'outline'}
      onClick={() => download(kind)}
      disabled={busy !== null}
      title={outputDetail(kind)}
      aria-label={t(kind === 'audio' ? 'download_audio' : 'download_video')}
    >
      {busy === kind && <Loader2 className="h-4 w-4 animate-spin" strokeWidth={1.75} />}
      {t(kind)}
    </Button>
  )

  const idle = !analyzing && !info && !playlist && error === null
  /** Un résultat affiché porte l'action principale : « Analyser » lui cède l'aplat. */
  const hasResult = !analyzing && (info !== null || playlist !== null)

  return (
    <div
      className="w-full max-w-[52rem]"
      onDragOver={(e) => {
        if (mode !== 'single') return
        e.preventDefault()
        setDragging(true)
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false)
      }}
      onDrop={onDrop}
    >
      <div className="mb-5 flex items-center justify-between gap-4">
        <h1 className="text-xl">{t('title')}</h1>
        {/* Sélecteur un lien / en masse */}
        <div role="radiogroup" aria-label={t('mode_label')} className={segmentedClass}>
          {(['single', 'bulk'] as const).map((m) => (
            <button
              key={m}
              role="radio"
              aria-checked={mode === m}
              onClick={() => setMode(m)}
              className={segmentClass(mode === m)}
            >
              {t(m === 'single' ? 'mode_single' : 'mode_bulk')}
            </button>
          ))}
        </div>
      </div>

      {/* Le panneau reste monté : basculer d'un mode à l'autre ne vide pas la liste. */}
      <div className={cn(mode !== 'bulk' && 'hidden')}>
        <BulkPanel />
      </div>

      <div className={cn(mode !== 'single' && 'hidden')}>
        {/*
          Barre de saisie : seul contrôle de 40 px. Le champ a le focus dès
          l'ouverture, d'où un simple filet à la couleur de l'anneau plutôt qu'un
          contour épais qui resterait affiché en permanence.
        */}
        <div
          className={cn(
            'no-drag flex h-10 items-center gap-1 rounded-md border bg-card pl-2.5 pr-1 transition-colors duration-100',
            invalid ? 'border-destructive' : 'border-input has-[input:focus-visible]:border-ring',
            dragging && 'border-dashed border-ring'
          )}
        >
          <input
            ref={inputRef}
            autoFocus
            type="url"
            inputMode="url"
            spellCheck={false}
            value={url}
            onChange={(e) => {
              setUrl(e.target.value)
              setInvalid(false)
            }}
            onPaste={onPaste}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void analyzeUrl(url)
              else if (e.key === 'Escape' && analyzing) cancel()
            }}
            placeholder={dragging ? t('drop_hint') : t('url_placeholder')}
            aria-label={t('url_label')}
            aria-invalid={invalid}
            aria-describedby={invalid ? 'home-url-error' : undefined}
            className="h-full min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
          />
          {url && (
            <Button
              variant="ghost"
              size="icon"
              onClick={clear}
              title={t('clear')}
              aria-label={t('clear')}
            >
              <X className="h-4 w-4" strokeWidth={1.75} />
            </Button>
          )}
          <Button variant="ghost" onClick={paste} title={t('paste_title')}>
            {t('paste')}
          </Button>
          {analyzing ? (
            <Button variant="outline" onClick={cancel}>
              {t('cancel')}
            </Button>
          ) : (
            <Button
              variant={hasResult ? 'outline' : 'default'}
              onClick={() => analyzeUrl(url)}
              disabled={!url.trim()}
            >
              {t('analyze')}
            </Button>
          )}
        </div>
        {invalid && (
          <p id="home-url-error" role="alert" className="mt-2 text-xs text-destructive">
            {t('url_invalid')}
          </p>
        )}

        {/* Chargement */}
        {analyzing && (
          <p
            role="status"
            aria-busy="true"
            className="mt-4 flex items-center gap-2 text-sm text-muted-foreground"
          >
            <Loader2 className="h-4 w-4 animate-spin" strokeWidth={1.75} />
            {t('analyzing')}
          </p>
        )}

        {/* Échec d'analyse */}
        {error !== null && !analyzing && (
          <div role="alert" className="mt-4">
            <p className="text-sm text-destructive">{error ? t('error_title') : t('error_generic')}</p>
            {/* Le détail vient de yt-dlp : seule piste exploitable, donc copiable. */}
            {error && (
              <p className="mt-1 select-text break-words text-xs text-muted-foreground">{error}</p>
            )}
            <Button
              variant="outline"
              className="mt-3"
              onClick={() => {
                const last = lastTarget.current
                if (last) void analyzeUrl(last.raw, last.wholePlaylist)
              }}
            >
              {t('retry')}
            </Button>
          </div>
        )}

        {/* Playlist */}
        {playlist && !analyzing && <PlaylistCard key={sourceUrl} playlist={playlist} />}

        {/* Résultat */}
        {info && summary && !analyzing && (
          <section className="mt-6">
            <div className="flex gap-4">
              <div className="flex aspect-video w-40 shrink-0 items-center justify-center overflow-hidden rounded-md bg-muted">
                {info.thumbnail && !thumbFailed ? (
                  <img
                    src={info.thumbnail}
                    alt=""
                    referrerPolicy="no-referrer"
                    onError={() => setThumbFailed(true)}
                    className="h-full w-full object-cover"
                  />
                ) : summary.audioOnly ? (
                  <Music className="h-5 w-5 text-muted-foreground" strokeWidth={1.75} />
                ) : (
                  <Film className="h-5 w-5 text-muted-foreground" strokeWidth={1.75} />
                )}
              </div>
              <div className="min-w-0 flex-1">
                <h2 className="line-clamp-2 text-sm font-semibold" title={info.title}>
                  {info.title}
                </h2>
                <p className="mt-1 truncate text-xs text-muted-foreground">
                  {[
                    info.uploader,
                    info.duration ? formatDuration(info.duration) : null,
                    info.extractor
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </p>

                {/* Un clic = un téléchargement, à la meilleure qualité du profil. */}
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  {!summary.audioOnly && actionButton('video', true)}
                  {actionButton('audio', summary.audioOnly)}
                  <span className="min-w-0 truncate text-xs text-muted-foreground">
                    {outputDetail(summary.audioOnly ? 'audio' : 'video')}
                  </span>
                  <div className="ml-auto flex items-center gap-1">
                    {hasPlaylistParam(sourceUrl) && (
                      <Button variant="ghost" onClick={() => analyzeUrl(sourceUrl, true)}>
                        {t('whole_playlist')}
                      </Button>
                    )}
                    <Button
                      variant="ghost"
                      onClick={() => setShowOptions((v) => !v)}
                      aria-expanded={showOptions}
                      aria-controls="home-options"
                    >
                      {t('options')}
                      <ChevronDown
                        className={cn('h-4 w-4', showOptions && 'rotate-180')}
                        strokeWidth={1.75}
                      />
                    </Button>
                  </div>
                </div>

                {downloadError && (
                  <p role="alert" className="mt-2 break-words text-xs text-destructive">
                    {downloadError}
                  </p>
                )}

                {added && (
                  <p className="mt-2 flex items-center gap-2 text-xs text-muted-foreground">
                    <Check className="h-4 w-4 shrink-0 text-success" strokeWidth={1.75} />
                    {t('added')}
                    <button onClick={() => setScreen('downloads')} className={linkClass}>
                      {t('view_downloads')}
                    </button>
                  </p>
                )}
              </div>
            </div>

            {showOptions && (
              <div id="home-options" className="mt-4 space-y-3 border-t border-border pt-4">
                {summary.heights.length > 1 && (
                  <div className="flex flex-wrap items-center gap-2">
                    <span id="home-resolution" className="w-24 shrink-0 text-sm text-muted-foreground">
                      {t('resolution')}
                    </span>
                    <div
                      role="radiogroup"
                      aria-labelledby="home-resolution"
                      className={cn(segmentedClass, 'shrink flex-wrap')}
                    >
                      {[null, ...summary.heights].map((h) => (
                        <button
                          key={h ?? 'best'}
                          role="radio"
                          aria-checked={height === h}
                          onClick={() => setHeight(h)}
                          className={segmentClass(height === h)}
                        >
                          {h === null ? t('resolution_best') : `${h}p`}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {needsH264Transcode(profile, height) && (
                  <p className="text-xs text-muted-foreground">{t('transcode_note')}</p>
                )}

                {info.duration ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <span id="home-cut" className="w-24 shrink-0 text-sm text-muted-foreground">
                      {t('cut')}
                    </span>
                    <div
                      role="group"
                      aria-labelledby="home-cut"
                      className="flex flex-wrap items-center gap-2"
                    >
                      <input
                        value={cutStart}
                        onChange={(e) => setCutStart(e.target.value)}
                        placeholder={t('cut_start')}
                        aria-label={t('cut_start')}
                        spellCheck={false}
                        className={cn(fieldClass, 'w-28 tabular-nums')}
                      />
                      <span className="text-sm text-muted-foreground">{t('cut_to')}</span>
                      <input
                        value={cutEnd}
                        onChange={(e) => setCutEnd(e.target.value)}
                        placeholder={formatDuration(info.duration)}
                        aria-label={t('cut_end')}
                        spellCheck={false}
                        className={cn(fieldClass, 'w-28 tabular-nums')}
                      />
                      <span className="text-xs text-muted-foreground">{t('cut_hint')}</span>
                    </div>
                  </div>
                ) : null}

                {info.subtitles.length > 0 && (
                  <div className="flex items-center gap-2">
                    <label
                      htmlFor="home-subtitles"
                      className="w-24 shrink-0 text-sm text-muted-foreground"
                    >
                      {t('subtitles')}
                    </label>
                    <select
                      id="home-subtitles"
                      value={subtitle}
                      onChange={(e) => setSubtitle(e.target.value)}
                      className={cn(fieldClass, 'max-w-xs')}
                    >
                      <option value="">{t('subtitles_none')}</option>
                      {info.subtitles.map((s) => (
                        <option key={`${s.lang}-${s.auto}`} value={s.lang}>
                          {s.auto ? t('subtitles_auto', { name: s.name }) : s.name}
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                {/* Rappel du profil de sortie : c'est lui qui décide des codecs. */}
                <p className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
                  {t(profile === 'max' ? 'profile_max' : 'profile_compatible')}
                  <button onClick={() => setScreen('settings')} className={linkClass}>
                    {t('open_settings')}
                  </button>
                </p>
              </div>
            )}
          </section>
        )}

        {/* Derniers liens analysés */}
        {idle && recent.length > 0 && (
          <section className="mt-6" aria-label={t('recent')}>
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold">{t('recent')}</h2>
              <Button
                variant="ghost"
                size="icon"
                onClick={() => {
                  saveRecent([])
                  setRecent([])
                }}
                title={t('recent_clear')}
                aria-label={t('recent_clear')}
              >
                <Trash2 className="h-4 w-4" strokeWidth={1.75} />
              </Button>
            </div>
            <ul className="mt-2 divide-y divide-border rounded-lg border border-border bg-card">
              {recent.map((r) => (
                <li key={r.url}>
                  <button
                    onClick={() => analyzeUrl(r.url)}
                    title={r.url}
                    className="no-drag flex h-8 w-full items-center gap-3 px-3 text-left text-sm transition-colors duration-100 hover:bg-muted"
                  >
                    <span className="min-w-0 flex-1 truncate">{r.title}</span>
                    <span className="shrink-0 text-xs text-muted-foreground">{hostOf(r.url)}</span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
    </div>
  )
}
