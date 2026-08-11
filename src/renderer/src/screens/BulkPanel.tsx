import { useState } from 'react'
import { Loader2, FileUp, ListVideo, Download, CheckCircle2, XCircle } from 'lucide-react'
import { Button } from '@components/ui/button'
import { cn } from '@lib/utils'
import { useDownloads } from '../stores/useDownloads'
import { useSettings } from '../stores/useSettings'
import { useUI } from '../stores/useUI'
import type { BulkAnalyzeResult, DownloadRequest } from '../../../shared/ipc'
import { buildAudioSelector, buildVideoSelector, expectedExt } from '../../../shared/formats'

interface Row extends BulkAnalyzeResult {
  selected: boolean
  quality: 'best' | 'audio'
}

export function BulkPanel(): React.JSX.Element {
  const [text, setText] = useState('')
  const [analyzing, setAnalyzing] = useState(false)
  const [rows, setRows] = useState<Row[]>([])
  const [playlistUrl, setPlaylistUrl] = useState('')
  const [expanding, setExpanding] = useState(false)
  const start = useDownloads((s) => s.start)
  const settings = useSettings((s) => s.data)
  const setScreen = useUI((s) => s.setScreen)
  // Mêmes règles de codecs que l'écran simple (profil de sortie des Paramètres).
  const profile = settings?.mediaProfile ?? 'compatible'
  const audioFormat = settings?.audioFormat ?? 'mp3'
  const container = settings?.videoContainer ?? 'mp4'

  const parseUrls = (): string[] =>
    text
      .split(/\r?\n/)
      .map((l) => l.trim().replace(/^["']|["'],?$/g, '').trim())
      .filter((l) => /^https?:\/\//i.test(l))

  const analyze = async (): Promise<void> => {
    const urls = parseUrls()
    if (urls.length === 0) return
    setAnalyzing(true)
    try {
      const res = await window.downloady.extract.analyzeBulk(urls)
      setRows(res.map((r) => ({ ...r, selected: r.status === 'ok', quality: 'best' })))
    } finally {
      setAnalyzing(false)
    }
  }

  const importFile = async (e: React.ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = e.target.files?.[0]
    if (!file) return
    const txt = await file.text()
    setText((prev) => (prev ? prev + '\n' : '') + txt)
    e.target.value = ''
  }

  const expand = async (): Promise<void> => {
    if (!/^https?:\/\//i.test(playlistUrl.trim())) return
    setExpanding(true)
    try {
      const res = await window.downloady.extract.expandPlaylist(playlistUrl.trim())
      const urls = res.entries.map((en) => en.url).join('\n')
      setText((prev) => (prev ? prev + '\n' : '') + urls)
      setPlaylistUrl('')
    } catch {
      /* pas une playlist ou échec */
    } finally {
      setExpanding(false)
    }
  }

  const toggleAll = (v: boolean): void => setRows((rs) => rs.map((r) => ({ ...r, selected: v && r.status === 'ok' })))
  const patch = (url: string, p: Partial<Row>): void =>
    setRows((rs) => rs.map((r) => (r.url === url ? { ...r, ...p } : r)))

  const selectedCount = rows.filter((r) => r.selected && r.status === 'ok').length

  const addSelected = async (): Promise<void> => {
    for (const r of rows) {
      if (!r.selected || r.status !== 'ok') continue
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
      await start(req)
    }
    setScreen('downloads')
  }

  return (
    <div className="flex flex-col gap-4">
      <textarea
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder={'Une URL par ligne…\nhttps://…\nhttps://…'}
        className="no-drag h-40 w-full resize-none rounded-lg border border-border bg-background p-3 text-sm outline-none"
      />

      <div className="flex flex-wrap items-center gap-2">
        <Button onClick={analyze} disabled={analyzing}>
          {analyzing ? <Loader2 className="h-4 w-4 animate-spin" /> : <ListVideo className="h-4 w-4" />}
          Analyser tout
        </Button>
        <label className="no-drag inline-flex h-9 cursor-pointer items-center gap-2 rounded-md border border-border px-4 text-sm hover:bg-muted">
          <FileUp className="h-4 w-4" /> Importer .txt/.csv
          <input type="file" accept=".txt,.csv" className="hidden" onChange={importFile} />
        </label>
        <div className="ml-auto flex items-center gap-2">
          <input
            value={playlistUrl}
            onChange={(e) => setPlaylistUrl(e.target.value)}
            placeholder="URL de playlist à développer"
            className="no-drag w-56 rounded-md border border-border bg-background px-2 py-1.5 text-sm outline-none"
          />
          <Button variant="outline" size="sm" onClick={expand} disabled={expanding}>
            {expanding ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
            Développer
          </Button>
        </div>
      </div>

      {rows.length > 0 && (
        <div className="rounded-lg border border-border">
          <div className="flex items-center gap-3 border-b border-border p-2 text-sm">
            <button className="no-drag text-xs text-muted-foreground hover:text-foreground" onClick={() => toggleAll(true)}>
              Tout sélectionner
            </button>
            <button className="no-drag text-xs text-muted-foreground hover:text-foreground" onClick={() => toggleAll(false)}>
              Aucun
            </button>
            <span className="ml-auto text-xs text-muted-foreground">
              {rows.filter((r) => r.status === 'ok').length} ok · {rows.filter((r) => r.status === 'error').length} échec(s)
            </span>
          </div>
          <div className="max-h-80 overflow-auto">
            {rows.map((r) => (
              <div key={r.url} className="flex items-center gap-2 border-b border-border/60 p-2 last:border-0">
                <input
                  type="checkbox"
                  className="no-drag h-4 w-4"
                  disabled={r.status !== 'ok'}
                  checked={r.selected}
                  onChange={(e) => patch(r.url, { selected: e.target.checked })}
                />
                {r.status === 'ok' ? (
                  <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-500" />
                ) : (
                  <XCircle className="h-4 w-4 shrink-0 text-destructive" />
                )}
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm" title={r.title ?? r.url}>
                    {r.title ?? r.url}
                  </div>
                  {r.status === 'error' && (
                    <div className="truncate text-xs text-destructive">{r.error}</div>
                  )}
                </div>
                {r.status === 'ok' && (
                  <select
                    value={r.quality}
                    onChange={(e) => patch(r.url, { quality: e.target.value as Row['quality'] })}
                    className="no-drag rounded-md border border-border bg-background px-2 py-1 text-xs outline-none"
                  >
                    <option value="best">Vidéo (meilleure)</option>
                    <option value="audio">Audio</option>
                  </select>
                )}
              </div>
            ))}
          </div>
          <div className="flex justify-end border-t border-border p-2">
            <Button onClick={addSelected} disabled={selectedCount === 0} className={cn(selectedCount === 0 && 'opacity-50')}>
              <Download className="h-4 w-4" /> Ajouter à la file ({selectedCount})
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}
