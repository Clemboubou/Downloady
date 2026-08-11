import { useEffect, useState } from 'react'
import { Search, Loader2, ClipboardPaste, Download, Music, Film, X } from 'lucide-react'
import { Button } from '@components/ui/button'
import { cn, formatBytes, formatDuration, ipcErrorMessage } from '@lib/utils'
import { useDownloads } from '../stores/useDownloads'
import { useSettings } from '../stores/useSettings'
import { useUI } from '../stores/useUI'
import { BulkPanel } from './BulkPanel'
import type { DownloadRequest, MediaInfo } from '../../../shared/ipc'
import type { AudioFormat, MediaProfile, VideoContainer } from '../../../shared/formats'
import { buildAudioSelector, buildVideoSelector, expectedExt } from '../../../shared/formats'

interface QualityOption {
  key: string
  label: string
  selector: string
  ext: string
  actionType: DownloadRequest['actionType']
  filesize: number | null
}

/**
 * Les sélecteurs sont construits depuis le profil de sortie (Paramètres) :
 * en « compatible montage » ils imposent H.264 + AAC, sans quoi YouTube sert
 * de l'AV1/VP9 + Opus que Vegas et Audacity refusent.
 */
function buildOptions(
  info: MediaInfo,
  profile: MediaProfile,
  audioFormat: AudioFormat,
  container: VideoContainer
): QualityOption[] {
  const videoExt = expectedExt('video', profile, audioFormat, container)
  const opts: QualityOption[] = [
    {
      key: 'best',
      label:
        profile === 'max'
          ? 'Qualité maximale (vidéo + audio)'
          : 'Meilleure qualité compatible montage',
      selector: buildVideoSelector(profile),
      ext: videoExt,
      actionType: 'video',
      filesize: null
    }
  ]

  // Hauteurs vidéo distinctes, décroissantes.
  const heights = new Set<number>()
  for (const f of info.formats) {
    if ((f.kind === 'video' || f.kind === 'progressive') && f.height) heights.add(f.height)
  }
  for (const h of [...heights].sort((a, b) => b - a)) {
    const best = info.formats
      .filter((f) => f.height === h && (f.kind === 'video' || f.kind === 'progressive'))
      .sort((a, b) => (b.tbr ?? 0) - (a.tbr ?? 0))[0]
    opts.push({
      key: `v${h}`,
      label: `${h}p`,
      selector: buildVideoSelector(profile, h),
      ext: videoExt,
      actionType: 'video',
      filesize: best?.filesize ?? null
    })
  }

  opts.push({
    key: 'audio',
    label:
      profile === 'max'
        ? 'Audio seul (flux natif)'
        : `Audio seul (${audioFormat.toUpperCase()})`,
    selector: buildAudioSelector(profile),
    ext: expectedExt('audio', profile, audioFormat),
    actionType: 'audio',
    filesize: null
  })

  return opts
}

export function Home(): React.JSX.Element {
  const [url, setUrl] = useState('')
  const [analyzing, setAnalyzing] = useState(false)
  const [info, setInfo] = useState<MediaInfo | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [selected, setSelected] = useState<string>('best')
  const [subtitle, setSubtitle] = useState<string>('')
  const [mode, setMode] = useState<'single' | 'bulk'>('single')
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
      setUrl(pendingExtractUrl)
      setPendingExtractUrl(null)
      void analyzeUrl(pendingExtractUrl)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingExtractUrl])

  const analyzeUrl = async (value: string): Promise<void> => {
    if (!value.trim()) return
    setAnalyzing(true)
    setError(null)
    setInfo(null)
    try {
      const result = await window.downloady.extract.analyze(value.trim())
      setInfo(result)
      setSelected('best')
      setSubtitle('')
    } catch (e) {
      // Le détail vient de yt-dlp (« Video unavailable », « Sign in to confirm
      // your age »…) : le masquer derrière un texte générique privait
      // l'utilisateur de la seule information exploitable.
      setError(
        'Extraction impossible : cette page n’a pas de lien téléchargeable ou est temporairement bloquée.\n' +
          ipcErrorMessage(e)
      )
    } finally {
      setAnalyzing(false)
    }
  }

  const analyze = (): Promise<void> => analyzeUrl(url)

  const paste = async (): Promise<void> => {
    try {
      const text = await navigator.clipboard.readText()
      if (text) setUrl(text.trim())
    } catch {
      /* clipboard indisponible */
    }
  }

  const profile: MediaProfile = settings?.mediaProfile ?? 'compatible'
  const audioFormat: AudioFormat = settings?.audioFormat ?? 'mp3'
  const container: VideoContainer = settings?.videoContainer ?? 'mp4'
  const options = info ? buildOptions(info, profile, audioFormat, container) : []
  const chosen = options.find((o) => o.key === selected) ?? options[0]

  const download = async (): Promise<void> => {
    if (!info || !chosen) return
    const req: DownloadRequest = {
      url: info.webpageUrl,
      title: info.title,
      thumbnail: info.thumbnail,
      formatSelector: chosen.selector,
      ext: chosen.ext,
      actionType: chosen.actionType,
      subtitleLang: subtitle || null
    }
    try {
      await start(req)
    } catch (e) {
      setError(`Téléchargement impossible : ${ipcErrorMessage(e)}`)
      return
    }
    setScreen('downloads')
  }

  return (
    <div className="mx-auto max-w-3xl">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-semibold">Télécharger un média</h1>
        {/* Sélecteur simple / en masse */}
        <div className="no-drag flex rounded-md border border-border p-0.5 text-sm">
          <button
            onClick={() => setMode('single')}
            className={cn('rounded px-3 py-1', mode === 'single' ? 'bg-accent' : 'text-muted-foreground')}
          >
            Simple
          </button>
          <button
            onClick={() => setMode('bulk')}
            className={cn('rounded px-3 py-1', mode === 'bulk' ? 'bg-accent' : 'text-muted-foreground')}
          >
            En masse
          </button>
        </div>
      </div>
      <p className="mt-1 text-sm text-muted-foreground">
        {mode === 'single'
          ? 'Colle l’URL d’une page contenant une vidéo, un son ou une image.'
          : 'Colle plusieurs URL (une par ligne) ou importe un fichier .txt/.csv.'}
      </p>

      {mode === 'bulk' ? (
        <div className="mt-6">
          <BulkPanel />
        </div>
      ) : (
        <>
      {/* Barre de saisie */}
      <div className="no-drag mt-6 flex items-center gap-2 rounded-lg border border-border bg-card p-2">
        <Search className="ml-1 h-4 w-4 shrink-0 text-muted-foreground" />
        <input
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && analyze()}
          placeholder="Rechercher ou coller une URL à télécharger"
          className="flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
        />
        {url && (
          <button onClick={() => setUrl('')} className="p-1 text-muted-foreground hover:text-foreground">
            <X className="h-4 w-4" />
          </button>
        )}
        <Button variant="ghost" size="sm" onClick={paste}>
          <ClipboardPaste className="h-4 w-4" /> Coller
        </Button>
        <Button size="sm" onClick={analyze} disabled={analyzing || !url.trim()}>
          {analyzing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Search className="h-4 w-4" />}
          Analyser
        </Button>
      </div>

      {error && (
        <div className="mt-4 whitespace-pre-line rounded-lg border border-destructive/40 bg-destructive/10 p-4 text-sm text-destructive">
          {error}
        </div>
      )}

      {/* Résultat */}
      {info && chosen && (
        <div className="mt-6 rounded-lg border border-border bg-card p-4">
          <div className="flex gap-4">
            {info.thumbnail && (
              <img
                src={info.thumbnail}
                alt=""
                className="h-24 w-40 shrink-0 rounded-md object-cover"
              />
            )}
            <div className="min-w-0 flex-1">
              <h2 className="truncate font-medium" title={info.title}>
                {info.title}
              </h2>
              <p className="mt-1 text-xs text-muted-foreground">
                {info.uploader && <span>{info.uploader}</span>}
                {info.duration ? <span> · {formatDuration(info.duration)}</span> : null}
                {info.extractor ? <span> · {info.extractor}</span> : null}
              </p>
            </div>
          </div>

          {/* Choix de qualité */}
          <div className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-3">
            {options.map((o) => (
              <button
                key={o.key}
                onClick={() => setSelected(o.key)}
                className={cn(
                  'no-drag flex flex-col items-start rounded-md border p-2 text-left text-sm transition-colors',
                  selected === o.key
                    ? 'border-primary bg-accent'
                    : 'border-border hover:bg-muted'
                )}
              >
                <span className="flex items-center gap-1.5 font-medium">
                  {o.actionType === 'audio' ? (
                    <Music className="h-3.5 w-3.5" />
                  ) : (
                    <Film className="h-3.5 w-3.5" />
                  )}
                  {o.label}
                </span>
                <span className="text-xs text-muted-foreground">
                  {o.ext.toUpperCase()}
                  {o.filesize ? ` · ${formatBytes(o.filesize)}` : ''}
                </span>
              </button>
            ))}
          </div>

          {/* Rappel du profil de sortie : c'est lui qui décide des codecs. */}
          <p className="mt-2 text-xs text-muted-foreground">
            {profile === 'max'
              ? 'Profil « qualité maximale » : flux natifs (AV1/VP9 + Opus), refusés par Sony Vegas et Audacity.'
              : `Profil « compatible montage » : H.264 + AAC en MP4, audio en ${audioFormat.toUpperCase()}.`}{' '}
            Modifiable dans Paramètres.
          </p>

          {/* Sous-titres */}
          {info.subtitles.length > 0 && (
            <div className="mt-3 flex items-center gap-2 text-sm">
              <label className="text-muted-foreground">Sous-titres :</label>
              <select
                value={subtitle}
                onChange={(e) => setSubtitle(e.target.value)}
                className="no-drag rounded-md border border-border bg-background px-2 py-1 text-sm outline-none"
              >
                <option value="">Aucun</option>
                {info.subtitles.map((s) => (
                  <option key={`${s.lang}-${s.auto}`} value={s.lang}>
                    {s.name} {s.auto ? '(auto)' : ''}
                  </option>
                ))}
              </select>
            </div>
          )}

          <div className="mt-4 flex justify-end">
            <Button onClick={download}>
              <Download className="h-4 w-4" /> Télécharger
            </Button>
          </div>
        </div>
      )}
        </>
      )}
    </div>
  )
}
