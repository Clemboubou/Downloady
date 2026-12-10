import { useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Check, ListPlus, Loader2, RotateCcw, Trash2, X } from 'lucide-react'
import { Button } from '@components/ui/button'
import { cn } from '@lib/utils'
import { useDownloads } from '../stores/useDownloads'
import { useSettings } from '../stores/useSettings'
import { useUI } from '../stores/useUI'
import {
  analyzeErrorMessage,
  fieldClass,
  linkClass,
  normalizeUrl,
  parseUrlList,
  readClipboard,
  segmentClass,
  segmentedClass
} from './homeTools'
import type { DownloadRequest } from '../../../shared/ipc'
import { buildAudioSelector, buildVideoSelector, expectedExt } from '../../../shared/formats'

type Quality = 'best' | 'audio'

interface Row {
  url: string
  status: 'pending' | 'ok' | 'error'
  title: string | null
  thumbnail: string | null
  error: string | null
  selected: boolean
  quality: Quality
}

/** Analyses simultanées : même borne que le pool du process main (analyzeMany). */
const CONCURRENCY = 4
/** Au-delà, ce n'est plus une liste de liens : on refuse plutôt que de figer l'écran. */
const IMPORT_MAX_BYTES = 2 * 1024 * 1024
const INVALID_SHOWN = 3

export function BulkPanel(): React.JSX.Element {
  const { t } = useTranslation('bulk')
  const [text, setText] = useState('')
  const [rows, setRows] = useState<Row[]>([])
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null)
  const [playlistUrl, setPlaylistUrl] = useState('')
  const [expanding, setExpanding] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [adding, setAdding] = useState<{ done: number; total: number } | null>(null)
  const [addedCount, setAddedCount] = useState(0)
  const fileRef = useRef<HTMLInputElement>(null)
  /** Numéro du lot en cours : l'annulation le change, les workers s'arrêtent. */
  const runId = useRef(0)
  const start = useDownloads((s) => s.start)
  const settings = useSettings((s) => s.data)
  const setScreen = useUI((s) => s.setScreen)
  // Mêmes règles de codecs que l'écran simple (profil de sortie des Paramètres).
  const profile = settings?.mediaProfile ?? 'compatible'
  const audioFormat = settings?.audioFormat ?? 'mp3'
  const container = settings?.videoContainer ?? 'mp4'

  const parsed = useMemo(() => parseUrlList(text), [text])
  const analyzing = progress !== null

  const append = (extra: string): void =>
    setText((prev) => (prev.trim() ? prev.replace(/\s+$/, '') + '\n' : '') + extra)

  const patch = (url: string, p: Partial<Row>): void =>
    setRows((rs) => rs.map((r) => (r.url === url ? { ...r, ...p } : r)))

  /**
   * Analyse lien par lien avec un pool borné.
   *
   * POURQUOI pas un seul appel analyzeBulk : il ne répond qu'à la toute fin.
   * Avec 50 liens, l'écran restait figé plusieurs minutes sans progression ni
   * possibilité d'arrêter, et un seul rejet IPC faisait tout perdre.
   */
  const run = async (urls: string[]): Promise<void> => {
    if (urls.length === 0) return
    const id = ++runId.current
    let cursor = 0
    let done = 0
    setProgress({ done: 0, total: urls.length })
    const worker = async (): Promise<void> => {
      while (cursor < urls.length && id === runId.current) {
        const url = urls[cursor++]
        let next: Partial<Row>
        try {
          const [res] = await window.downloady.extract.analyzeBulk([url])
          next =
            res?.status === 'ok'
              ? { status: 'ok', title: res.title, thumbnail: res.thumbnail, error: null, selected: true }
              : { status: 'error', error: analyzeErrorMessage(res?.error ?? ''), selected: false }
        } catch (e) {
          next = { status: 'error', error: analyzeErrorMessage(e), selected: false }
        }
        if (id !== runId.current) return
        patch(url, next)
        setProgress({ done: ++done, total: urls.length })
      }
    }
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, urls.length) }, worker))
    if (id === runId.current) setProgress(null)
  }

  const pendingRow = (url: string, quality: Quality = 'best'): Row => ({
    url,
    status: 'pending',
    title: null,
    thumbnail: null,
    error: null,
    selected: false,
    quality
  })

  const analyze = (): void => {
    if (parsed.urls.length === 0 || analyzing) return
    setMessage(null)
    setAddedCount(0)
    setRows(parsed.urls.map((u) => pendingRow(u)))
    void run(parsed.urls)
  }

  const retry = (urls: string[]): void => {
    if (urls.length === 0 || analyzing) return
    const again = new Set(urls)
    setRows((rs) => rs.map((r) => (again.has(r.url) ? pendingRow(r.url, r.quality) : r)))
    void run(urls)
  }

  /** Arrête les analyses en cours côté main ; leurs lignes en attente sont retirées. */
  const cancel = (): void => {
    runId.current++
    setProgress(null)
    void window.downloady.extract.cancel('bulk')
    setRows((rs) => rs.filter((r) => r.status !== 'pending'))
  }

  const paste = async (): Promise<void> => {
    const clip = (await readClipboard()).trim()
    if (!clip) {
      useUI.getState().notify(t('clipboard_empty'), 'info')
      return
    }
    append(clip)
  }

  const importFile = async (e: React.ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = e.target.files?.[0]
    // Réarmé tout de suite : sans cela, réimporter le même fichier ne déclenche rien.
    e.target.value = ''
    if (!file) return
    if (file.size > IMPORT_MAX_BYTES) {
      setMessage(t('import_too_big'))
      return
    }
    try {
      append(await file.text())
      setMessage(null)
    } catch {
      setMessage(t('import_failed'))
    }
  }

  const expand = async (): Promise<void> => {
    if (expanding) return
    const target = normalizeUrl(playlistUrl)
    if (!target) {
      setMessage(t('playlist_invalid'))
      return
    }
    setExpanding(true)
    setMessage(null)
    try {
      const res = await window.downloady.extract.expandPlaylist(target, 'bulk')
      const urls = res.entries.flatMap((en) => normalizeUrl(en.url) ?? [])
      if (urls.length === 0) {
        setMessage(t('playlist_empty'))
        return
      }
      append(urls.join('\n'))
      setPlaylistUrl('')
      useUI.getState().notify(t('playlist_added', { count: urls.length }), 'success')
    } catch (e) {
      // Avant : échec avalé, le bouton semblait ne rien faire.
      setMessage(t('playlist_failed', { message: analyzeErrorMessage(e) || '—' }))
    } finally {
      setExpanding(false)
    }
  }

  const ready = rows.filter((r) => r.status === 'ok')
  const failed = rows.filter((r) => r.status === 'error')
  const selectedCount = ready.filter((r) => r.selected).length
  const toggleAll = (v: boolean): void =>
    setRows((rs) => rs.map((r) => ({ ...r, selected: v && r.status === 'ok' })))
  const setAllQuality = (quality: Quality): void =>
    setRows((rs) => rs.map((r) => ({ ...r, quality })))
  const commonQuality: Quality | null =
    ready.length > 0 && ready.every((r) => r.quality === ready[0].quality) ? ready[0].quality : null

  const addSelected = async (): Promise<void> => {
    const batch = rows.filter((r) => r.selected && r.status === 'ok')
    if (batch.length === 0 || adding) return
    const sent = new Set<string>()
    let ko = 0
    setAddedCount(0)
    setAdding({ done: 0, total: batch.length })
    for (const r of batch) {
      const audio = r.quality === 'audio'
      const req: DownloadRequest = {
        url: r.url,
        title: r.title ?? r.url,
        thumbnail: r.thumbnail,
        formatSelector: audio ? buildAudioSelector(profile) : buildVideoSelector(profile),
        ext: expectedExt(audio ? 'audio' : 'video', profile, audioFormat, container),
        actionType: audio ? 'audio' : 'video',
        subtitleLang: null
      }
      // Avant : le premier refus interrompait le lot sans message, à mi-chemin.
      try {
        await start(req)
        sent.add(r.url)
      } catch {
        ko++
      }
      setAdding({ done: sent.size + ko, total: batch.length })
    }
    setAdding(null)
    setAddedCount(sent.size)
    // Les lignes parties quittent la liste : un second clic ne les double pas.
    setRows((rs) => rs.filter((r) => !sent.has(r.url)))
    if (ko === 0 && sent.size === ready.length && failed.length === 0) setText('')
    const { notify } = useUI.getState()
    if (sent.size > 0) notify(t('added', { count: sent.size }), 'success')
    if (ko > 0) notify(t('add_failed', { count: ko }), 'error')
  }

  /** Compteurs sur une ligne : ce qui sera réellement analysé, et ce qui a été écarté. */
  const counters = [
    t('count_valid', { count: parsed.urls.length }),
    parsed.duplicates > 0 ? t('count_duplicates', { count: parsed.duplicates }) : null,
    parsed.invalid.length > 0 ? t('count_invalid', { count: parsed.invalid.length }) : null
  ]
    .filter(Boolean)
    .join(' · ')

  /** Annonce vocale par paliers de 10 % : pas une annonce par lien analysé. */
  const progressStep = progress ? Math.floor((progress.done / progress.total) * 10) * 10 : 0

  return (
    <div className="flex flex-col gap-3">
      <div>
        <textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder={t('placeholder')}
          aria-label={t('urls_label')}
          spellCheck={false}
          className={cn(fieldClass, 'block h-40 w-full resize-none py-2')}
        />
        {text.trim() && (
          <p className="mt-1 text-xs text-muted-foreground" aria-live="polite">
            {counters}
          </p>
        )}
        {parsed.invalid.length > 0 && (
          <ul className="mt-1 text-xs text-muted-foreground">
            {parsed.invalid.slice(0, INVALID_SHOWN).map((line, i) => (
              <li key={i} className="truncate" title={line}>
                {line}
              </li>
            ))}
            {parsed.invalid.length > INVALID_SHOWN && (
              <li>{t('invalid_more', { count: parsed.invalid.length - INVALID_SHOWN })}</li>
            )}
          </ul>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {/* Dès qu'une liste est affichée, l'aplat revient à « Ajouter ». */}
        <Button
          variant={rows.length > 0 ? 'outline' : 'default'}
          onClick={analyze}
          disabled={analyzing || parsed.urls.length === 0}
        >
          {analyzing && <Loader2 className="h-4 w-4 animate-spin" strokeWidth={1.75} />}
          {parsed.urls.length > 0 ? t('analyze_count', { count: parsed.urls.length }) : t('analyze')}
        </Button>
        <Button variant="ghost" onClick={paste}>
          {t('paste')}
        </Button>
        {/* Un vrai bouton (et non un label) : atteignable au clavier. */}
        <Button variant="ghost" onClick={() => fileRef.current?.click()} title={t('import_title')}>
          {t('import')}
        </Button>
        <input
          ref={fileRef}
          type="file"
          accept=".txt,.csv,text/plain,text/csv"
          className="hidden"
          tabIndex={-1}
          aria-hidden="true"
          onChange={importFile}
        />
        {text && (
          <Button
            variant="ghost"
            size="icon"
            onClick={() => setText('')}
            title={t('clear')}
            aria-label={t('clear')}
          >
            <Trash2 className="h-4 w-4" strokeWidth={1.75} />
          </Button>
        )}

        <div className="ml-auto flex items-center gap-1">
          <input
            value={playlistUrl}
            onChange={(e) => setPlaylistUrl(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && void expand()}
            placeholder={t('playlist_placeholder')}
            aria-label={t('playlist_label')}
            spellCheck={false}
            className={cn(fieldClass, 'w-52')}
          />
          <Button
            variant="ghost"
            size="icon"
            onClick={expand}
            disabled={expanding || !playlistUrl.trim()}
            title={t('playlist_expand')}
            aria-label={t('playlist_expand')}
          >
            {expanding ? (
              <Loader2 className="h-4 w-4 animate-spin" strokeWidth={1.75} />
            ) : (
              <ListPlus className="h-4 w-4" strokeWidth={1.75} />
            )}
          </Button>
        </div>
      </div>

      {message && (
        <p role="alert" className="break-words text-xs text-destructive">
          {message}
        </p>
      )}

      {/* Progression de l'analyse */}
      {progress && (
        <div className="flex items-center gap-3">
          <div
            className="h-1 flex-1 overflow-hidden rounded-full bg-muted"
            role="progressbar"
            aria-label={t('row_pending')}
            aria-valuemin={0}
            aria-valuemax={progress.total}
            aria-valuenow={progress.done}
          >
            <div
              className="h-full rounded-full bg-primary"
              style={{ width: `${(progress.done / progress.total) * 100}%` }}
            />
          </div>
          <span className="sr-only" aria-live="polite">
            {t('progress_percent', { percent: progressStep })}
          </span>
          <span className="shrink-0 text-xs text-muted-foreground" aria-hidden="true">
            {t('progress', { done: progress.done, total: progress.total })}
          </span>
          <Button variant="outline" onClick={cancel}>
            {t('cancel')}
          </Button>
        </div>
      )}

      {addedCount > 0 && !adding && (
        <p className="flex items-center gap-2 text-xs text-muted-foreground">
          <Check className="h-4 w-4 shrink-0 text-success" strokeWidth={1.75} />
          {t('added', { count: addedCount })}
          <button onClick={() => setScreen('downloads')} className={linkClass}>
            {t('view_downloads')}
          </button>
        </p>
      )}

      {rows.length > 0 && (
        <div className="mt-3">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-2">
            <Button variant="ghost" onClick={() => toggleAll(true)} disabled={ready.length === 0}>
              {t('select_all')}
            </Button>
            <Button variant="ghost" onClick={() => toggleAll(false)} disabled={selectedCount === 0}>
              {t('select_none')}
            </Button>
            <span className="text-xs text-muted-foreground">
              {t('summary_ok', { count: ready.length })}
              {failed.length > 0 && (
                <>
                  {' · '}
                  <span className="text-destructive">
                    {t('summary_error', { count: failed.length })}
                  </span>
                </>
              )}
            </span>
            {failed.length > 0 && (
              <Button
                variant="ghost"
                onClick={() => retry(failed.map((r) => r.url))}
                disabled={analyzing}
              >
                {t('retry_failed')}
              </Button>
            )}
            {/* Bascule globale : choisir « audio » ligne par ligne sur 40 liens est pénible. */}
            <div className="ml-auto flex items-center gap-2">
              <span className="text-xs text-muted-foreground">{t('all_as')}</span>
              <div role="radiogroup" aria-label={t('all_as')} className={segmentedClass}>
                {(['best', 'audio'] as const).map((q) => (
                  <button
                    key={q}
                    role="radio"
                    aria-checked={commonQuality === q}
                    onClick={() => setAllQuality(q)}
                    className={segmentClass(commonQuality === q)}
                  >
                    {t(q === 'audio' ? 'audio' : 'video')}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <ul className="mt-2 max-h-80 divide-y divide-border overflow-auto rounded-lg border border-border bg-card">
            {rows.map((r) => {
              const label = r.title ?? r.url
              return (
                <li key={r.url} className="group flex min-h-10 items-center gap-3 px-3 py-1">
                  <input
                    type="checkbox"
                    className="no-drag h-4 w-4 shrink-0 accent-primary"
                    disabled={r.status !== 'ok'}
                    checked={r.selected}
                    onChange={(e) => patch(r.url, { selected: e.target.checked })}
                    aria-label={t('select_row', { title: label })}
                  />
                  <div className="min-w-0 flex-1">
                    <div
                      className={cn('truncate text-sm', r.status === 'pending' && 'text-muted-foreground')}
                      title={label}
                    >
                      {label}
                    </div>
                    {r.status === 'error' && (
                      <div className="line-clamp-2 select-text break-words text-xs text-destructive">
                        {r.error || t('row_error')}
                      </div>
                    )}
                  </div>
                  {/* L'état tient en un mot : seule l'erreur est colorée (ci-dessus). */}
                  {r.status === 'pending' && (
                    <span className="shrink-0 text-xs text-muted-foreground">{t('row_pending')}</span>
                  )}
                  {r.status !== 'pending' && (
                    <div className="flex shrink-0 items-center opacity-0 group-focus-within:opacity-100 group-hover:opacity-100">
                      {r.status === 'error' && (
                        <Button
                          variant="ghost"
                          size="icon"
                          onClick={() => retry([r.url])}
                          disabled={analyzing}
                          title={t('retry_row')}
                          aria-label={t('retry_row')}
                        >
                          <RotateCcw className="h-4 w-4" strokeWidth={1.75} />
                        </Button>
                      )}
                      <Button
                        variant="ghost"
                        size="icon"
                        onClick={() => setRows((rs) => rs.filter((x) => x.url !== r.url))}
                        title={t('remove_row')}
                        aria-label={t('remove_row')}
                      >
                        <X className="h-4 w-4" strokeWidth={1.75} />
                      </Button>
                    </div>
                  )}
                  {r.status === 'ok' && (
                    <select
                      value={r.quality}
                      onChange={(e) => patch(r.url, { quality: e.target.value as Quality })}
                      aria-label={t('quality_label')}
                      className={fieldClass}
                    >
                      <option value="best">{t('video')}</option>
                      <option value="audio">{t('audio')}</option>
                    </select>
                  )}
                </li>
              )
            })}
          </ul>

          <div className="mt-3 flex justify-end">
            <Button onClick={addSelected} disabled={selectedCount === 0 || adding !== null}>
              {adding && <Loader2 className="h-4 w-4 animate-spin" strokeWidth={1.75} />}
              {adding
                ? t('adding', { done: adding.done, total: adding.total })
                : t('add', { count: selectedCount })}
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}
