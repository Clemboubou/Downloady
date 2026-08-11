import { useMemo, useState } from 'react'
import { Play, FolderOpen, Music, Scissors, Trash2, FileVideo, Search, X } from 'lucide-react'
import { Button } from '@components/ui/button'
import { realExt } from '@lib/utils'
import { useDownloads } from '../stores/useDownloads'
import { openFilePath, reportIpcError, showFilePath } from '../stores/useUI'
import type { DownloadItem, TrimRequest } from '../../../shared/ipc'

function TrimModal({
  item,
  onClose
}: {
  item: DownloadItem
  onClose: () => void
}): React.JSX.Element {
  const [req, setReq] = useState<TrimRequest>({ start: 0, end: 30, fadeIn: 0, fadeOut: 0 })
  const field =
    'no-drag w-24 rounded-md border border-border bg-background px-2 py-1 text-sm outline-none'

  const run = (): void => {
    // Sans ce catch, un ffmpeg introuvable ou une source disparue ne produisait
    // aucun message : la fenêtre se fermait, rien ne se passait.
    window.downloady.media.trim(item.id, req).catch((e) => reportIpcError('Découpe impossible', e))
    onClose()
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50" onClick={onClose}>
      <div
        className="w-96 rounded-lg border border-border bg-card p-4"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-3 flex items-center justify-between">
          <h3 className="font-medium">Découper</h3>
          <button onClick={onClose} className="text-muted-foreground hover:text-foreground">
            <X className="h-4 w-4" />
          </button>
        </div>
        <p className="mb-3 truncate text-xs text-muted-foreground" title={item.title}>
          {item.title}
        </p>
        <div className="grid grid-cols-2 gap-3 text-sm">
          <label className="flex items-center justify-between gap-2">
            Début (s)
            <input
              type="number"
              min={0}
              className={field}
              value={req.start}
              onChange={(e) => setReq({ ...req, start: Number(e.target.value) })}
            />
          </label>
          <label className="flex items-center justify-between gap-2">
            Fin (s)
            <input
              type="number"
              min={0}
              className={field}
              value={req.end}
              onChange={(e) => setReq({ ...req, end: Number(e.target.value) })}
            />
          </label>
          <label className="flex items-center justify-between gap-2">
            Fondu ouv. (s)
            <input
              type="number"
              min={0}
              className={field}
              value={req.fadeIn}
              onChange={(e) => setReq({ ...req, fadeIn: Number(e.target.value) })}
            />
          </label>
          <label className="flex items-center justify-between gap-2">
            Fondu ferm. (s)
            <input
              type="number"
              min={0}
              className={field}
              value={req.fadeOut}
              onChange={(e) => setReq({ ...req, fadeOut: Number(e.target.value) })}
            />
          </label>
        </div>
        <div className="mt-4 flex justify-end gap-2">
          <Button variant="outline" size="sm" onClick={onClose}>
            Annuler
          </Button>
          <Button size="sm" onClick={run} disabled={req.end <= req.start}>
            <Scissors className="h-4 w-4" /> Découper
          </Button>
        </div>
      </div>
    </div>
  )
}

export function MyFiles(): React.JSX.Element {
  const items = useDownloads((s) => s.items)
  const remove = useDownloads((s) => s.remove)
  const [query, setQuery] = useState('')
  const [trimItem, setTrimItem] = useState<DownloadItem | null>(null)

  const files = useMemo(
    () =>
      items
        .filter((i) => i.status === 'completed' && i.filePath)
        .filter((i) => i.title.toLowerCase().includes(query.toLowerCase())),
    [items, query]
  )

  return (
    <div className="mx-auto max-w-3xl">
      <div className="flex items-center justify-between gap-4">
        <h1 className="text-2xl font-semibold">Mes fichiers</h1>
        <div className="no-drag flex items-center gap-2 rounded-md border border-border bg-background px-2">
          <Search className="h-3.5 w-3.5 text-muted-foreground" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filtrer par nom"
            className="w-48 bg-transparent py-1.5 text-sm outline-none"
          />
        </div>
      </div>

      {files.length === 0 ? (
        <div className="mt-16 flex flex-col items-center gap-2 text-center text-muted-foreground">
          <FileVideo className="h-10 w-10" />
          <p className="text-sm">Aucun fichier téléchargé pour l’instant</p>
        </div>
      ) : (
        <div className="mt-6 flex flex-col gap-2">
          {files.map((item) => {
            // Le fichier sur disque fait foi : la colonne `ext` peut annoncer un
            // format que le téléchargement n'a jamais produit.
            const ext = realExt(item.filePath, item.ext)
            return (
            <div key={item.id} className="flex items-center gap-3 rounded-lg border border-border bg-card p-3">
              <div className="flex h-12 w-16 shrink-0 items-center justify-center overflow-hidden rounded-md bg-muted">
                {item.thumbnail ? (
                  <img src={item.thumbnail} alt="" className="h-full w-full object-cover" />
                ) : (
                  <FileVideo className="h-5 w-5 text-muted-foreground" />
                )}
              </div>
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium" title={item.title}>
                  {item.title}
                </p>
                <p className="text-xs text-muted-foreground">{ext.toUpperCase()}</p>
              </div>
              <div className="flex items-center gap-1">
                <Button
                  variant="ghost"
                  size="icon"
                  title="Ouvrir"
                  onClick={() => item.filePath && openFilePath(item.filePath)}
                >
                  <Play className="h-4 w-4" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  title="Afficher le dossier"
                  onClick={() => item.filePath && showFilePath(item.filePath)}
                >
                  <FolderOpen className="h-4 w-4" />
                </Button>
                {ext !== 'mp3' && (
                  <Button
                    variant="ghost"
                    size="icon"
                    title="Convertir en MP3"
                    onClick={() =>
                      window.downloady.media
                        .convertToMp3(item.id)
                        .catch((e) => reportIpcError('Conversion MP3 impossible', e))
                    }
                  >
                    <Music className="h-4 w-4" />
                  </Button>
                )}
                <Button
                  variant="ghost"
                  size="icon"
                  title="Découper"
                  onClick={() => setTrimItem(item)}
                >
                  <Scissors className="h-4 w-4" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  title="Retirer de la liste"
                  onClick={() => remove(item.id)}
                >
                  <Trash2 className="h-4 w-4" />
                </Button>
              </div>
            </div>
            )
          })}
        </div>
      )}

      {trimItem && <TrimModal item={trimItem} onClose={() => setTrimItem(null)} />}
    </div>
  )
}
