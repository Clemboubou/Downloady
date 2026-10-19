import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Check, Loader2 } from 'lucide-react'
import { Button } from '@components/ui/button'
import { formatDuration } from '@lib/utils'
import { useDownloads } from '../stores/useDownloads'
import { useSettings } from '../stores/useSettings'
import { useUI } from '../stores/useUI'
import { linkClass, normalizeUrl, segmentClass, segmentedClass } from './homeTools'
import type { DownloadRequest } from '../../../shared/ipc'
import { buildAudioSelector, buildVideoSelector, expectedExt } from '../../../shared/formats'

export interface PlaylistData {
  title: string
  entries: { url: string; title: string; duration: number | null }[]
}

/**
 * Playlist développée : on coche, on choisit vidéo ou audio, on envoie le lot.
 * Les entrées viennent du mode « flat » de yt-dlp (titre + URL seulement) :
 * pas d'analyse par élément, donc pas de choix de résolution ici — chaque
 * téléchargement prend la meilleure qualité du profil de sortie.
 */
export function PlaylistCard({ playlist }: { playlist: PlaylistData }): React.JSX.Element {
  const { t } = useTranslation('home')
  const start = useDownloads((s) => s.start)
  const settings = useSettings((s) => s.data)
  const setScreen = useUI((s) => s.setScreen)
  const profile = settings?.mediaProfile ?? 'compatible'
  const audioFormat = settings?.audioFormat ?? 'mp3'
  const container = settings?.videoContainer ?? 'mp4'

  // Une playlist peut répéter une vidéo ou porter des entrées sans URL exploitable.
  const entries = useMemo(() => {
    const seen = new Set<string>()
    return playlist.entries.flatMap((e) => {
      const url = normalizeUrl(e.url)
      if (!url || seen.has(url)) return []
      seen.add(url)
      return [{ ...e, url, title: e.title || url }]
    })
  }, [playlist])

  const [picked, setPicked] = useState<Set<string>>(() => new Set(entries.map((e) => e.url)))
  const [kind, setKind] = useState<'video' | 'audio'>('video')
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null)
  const [addedCount, setAddedCount] = useState(0)

  const toggle = (url: string): void =>
    setPicked((prev) => {
      const next = new Set(prev)
      if (next.has(url)) next.delete(url)
      else next.add(url)
      return next
    })

  const downloadAll = async (): Promise<void> => {
    const batch = entries.filter((e) => picked.has(e.url))
    if (batch.length === 0 || progress) return
    const audio = kind === 'audio'
    let ok = 0
    let failed = 0
    setAddedCount(0)
    setProgress({ done: 0, total: batch.length })
    for (const e of batch) {
      const req: DownloadRequest = {
        url: e.url,
        title: e.title,
        thumbnail: null,
        formatSelector: audio ? buildAudioSelector(profile) : buildVideoSelector(profile),
        ext: expectedExt(kind, profile, audioFormat, container),
        actionType: kind,
        subtitleLang: null
      }
      // Un refus isolé ne doit pas faire perdre le reste du lot.
      try {
        await start(req)
        ok++
      } catch {
        failed++
      }
      setProgress({ done: ok + failed, total: batch.length })
    }
    setProgress(null)
    setAddedCount(ok)
    const { notify } = useUI.getState()
    if (ok > 0) notify(t('added_many', { count: ok }), 'success')
    if (failed > 0) notify(t('failed_many', { count: failed }), 'error')
  }

  const ext = expectedExt(kind, profile, audioFormat, container)

  return (
    <section className="mt-6" aria-label={t('playlist')}>
      <header className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-sm font-semibold" title={playlist.title}>
            {playlist.title}
          </h2>
          <p className="text-xs text-muted-foreground">
            {t('playlist_count', { count: entries.length })}
          </p>
        </div>
        <div className="flex shrink-0 gap-1">
          <Button
            variant="ghost"
            onClick={() => setPicked(new Set(entries.map((e) => e.url)))}
            disabled={picked.size === entries.length}
          >
            {t('select_all')}
          </Button>
          <Button variant="ghost" onClick={() => setPicked(new Set())} disabled={picked.size === 0}>
            {t('select_none')}
          </Button>
        </div>
      </header>

      <ul className="mt-2 max-h-80 divide-y divide-border overflow-auto rounded-lg border border-border bg-card">
        {entries.map((e, i) => (
          <li key={e.url}>
            <label className="no-drag flex h-8 cursor-pointer items-center gap-3 px-3 text-sm transition-colors duration-100 hover:bg-muted">
              <input
                type="checkbox"
                className="h-4 w-4 shrink-0 accent-primary"
                checked={picked.has(e.url)}
                onChange={() => toggle(e.url)}
                aria-label={t('select_item', { title: e.title })}
              />
              <span className="w-6 shrink-0 text-right text-xs text-muted-foreground">{i + 1}</span>
              <span className="min-w-0 flex-1 truncate" title={e.title}>
                {e.title}
              </span>
              {e.duration ? (
                <span className="shrink-0 text-xs text-muted-foreground">
                  {formatDuration(e.duration)}
                </span>
              ) : null}
            </label>
          </li>
        ))}
      </ul>

      <footer className="mt-3 flex flex-wrap items-center gap-3">
        <div role="radiogroup" aria-label={t('format_label')} className={segmentedClass}>
          {(['video', 'audio'] as const).map((k) => (
            <button
              key={k}
              role="radio"
              aria-checked={kind === k}
              onClick={() => setKind(k)}
              className={segmentClass(kind === k)}
            >
              {t(k)}
            </button>
          ))}
        </div>
        <span className="text-xs text-muted-foreground">{ext === 'auto' ? t('ext_native') : ext}</span>

        <div className="ml-auto flex items-center gap-3">
          {addedCount > 0 && !progress && (
            <span className="flex items-center gap-2 text-xs text-muted-foreground">
              <Check className="h-4 w-4 shrink-0 text-success" strokeWidth={1.75} />
              <button onClick={() => setScreen('downloads')} className={linkClass}>
                {t('view_downloads')}
              </button>
            </span>
          )}
          <Button onClick={downloadAll} disabled={picked.size === 0 || progress !== null}>
            {progress && <Loader2 className="h-4 w-4 animate-spin" strokeWidth={1.75} />}
            {progress
              ? t('adding', { done: progress.done, total: progress.total })
              : t('download_selection', { count: picked.size })}
          </Button>
        </div>
      </footer>
    </section>
  )
}
