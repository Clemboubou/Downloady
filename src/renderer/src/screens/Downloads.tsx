import {
  Pause,
  Play,
  X,
  RotateCcw,
  FolderOpen,
  FileVideo,
  Trash2,
  Loader2
} from 'lucide-react'
import { Button } from '@components/ui/button'
import { cn, formatBytes, formatSpeed, formatEta, realExt } from '@lib/utils'
import { useDownloads } from '../stores/useDownloads'
import { openFilePath, showFilePath } from '../stores/useUI'
import type { DownloadItem, DownloadStatus } from '../../../shared/ipc'

const STATUS_LABEL: Record<DownloadStatus, string> = {
  pending: 'En attente',
  downloading: 'Téléchargement',
  paused: 'En pause',
  processing: 'Traitement…',
  completed: 'Terminé',
  error: 'Échec'
}

const STATUS_COLOR: Record<DownloadStatus, string> = {
  pending: 'bg-slate-400',
  downloading: 'bg-blue-500',
  paused: 'bg-amber-500',
  processing: 'bg-violet-500',
  completed: 'bg-emerald-500',
  error: 'bg-red-500'
}

function Row({ item }: { item: DownloadItem }): React.JSX.Element {
  const { pause, resume, cancel, retry, remove } = useDownloads()
  const openFile = (): void => {
    if (item.filePath) openFilePath(item.filePath)
  }
  const showFolder = (): void => {
    if (item.filePath) showFilePath(item.filePath)
  }

  return (
    <div className="flex gap-3 rounded-lg border border-border bg-card p-3">
      <div className="flex h-16 w-24 shrink-0 items-center justify-center overflow-hidden rounded-md bg-muted">
        {item.thumbnail ? (
          <img src={item.thumbnail} alt="" className="h-full w-full object-cover" />
        ) : (
          <FileVideo className="h-6 w-6 text-muted-foreground" />
        )}
      </div>

      <div className="min-w-0 flex-1">
        <div className="flex items-start justify-between gap-2">
          <p className="truncate text-sm font-medium" title={item.title}>
            {item.title}
          </p>
          <span className="shrink-0 text-xs text-muted-foreground">
            {STATUS_LABEL[item.status]}
          </span>
        </div>

        {/* Barre de progression */}
        <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-muted">
          <div
            className={cn('h-full transition-all', STATUS_COLOR[item.status])}
            style={{ width: `${Math.max(2, item.progress)}%` }}
          />
        </div>

        <div className="mt-1.5 flex items-center justify-between text-xs text-muted-foreground">
          <span>
            {item.status === 'downloading' && (
              <>
                {Math.round(item.progress)}%
                {item.totalBytes
                  ? ` · ${formatBytes(item.downloadedBytes)} / ${formatBytes(item.totalBytes)}`
                  : ''}
                {item.speed ? ` · ${formatSpeed(item.speed)}` : ''}
                {item.eta ? ` · ${formatEta(item.eta)}` : ''}
              </>
            )}
            {item.status === 'processing' && (
              <span className="flex items-center gap-1">
                <Loader2 className="h-3 w-3 animate-spin" /> Fusion / traitement…
              </span>
            )}
            {item.status === 'error' && (
              <span className="text-destructive" title={item.errorMessage ?? ''}>
                {item.errorMessage?.slice(0, 80) ?? 'Erreur'}
              </span>
            )}
            {item.status === 'completed' && (
              <span>{realExt(item.filePath, item.ext).toUpperCase()}</span>
            )}
          </span>

          {/* Actions */}
          <div className="flex items-center gap-1">
            {item.status === 'downloading' && (
              <Button variant="ghost" size="icon" onClick={() => pause(item.id)} title="Pause">
                <Pause className="h-4 w-4" />
              </Button>
            )}
            {item.status === 'paused' && (
              <Button variant="ghost" size="icon" onClick={() => resume(item.id)} title="Reprendre">
                <Play className="h-4 w-4" />
              </Button>
            )}
            {item.status === 'error' && (
              <Button variant="ghost" size="icon" onClick={() => retry(item.id)} title="Réessayer">
                <RotateCcw className="h-4 w-4" />
              </Button>
            )}
            {item.status === 'completed' && (
              <>
                <Button variant="ghost" size="icon" onClick={openFile} title="Ouvrir">
                  <Play className="h-4 w-4" />
                </Button>
                <Button variant="ghost" size="icon" onClick={showFolder} title="Afficher le dossier">
                  <FolderOpen className="h-4 w-4" />
                </Button>
              </>
            )}
            {item.status === 'completed' ? (
              <Button variant="ghost" size="icon" onClick={() => remove(item.id)} title="Retirer">
                <Trash2 className="h-4 w-4" />
              </Button>
            ) : (
              <Button variant="ghost" size="icon" onClick={() => cancel(item.id)} title="Annuler">
                <X className="h-4 w-4" />
              </Button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

export function Downloads(): React.JSX.Element {
  const items = useDownloads((s) => s.items)
  const clearCompleted = useDownloads((s) => s.clearCompleted)
  const hasCompleted = items.some((i) => i.status === 'completed')

  return (
    <div className="mx-auto max-w-3xl">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-semibold">Téléchargements</h1>
        {hasCompleted && (
          <Button variant="outline" size="sm" onClick={clearCompleted}>
            <Trash2 className="h-4 w-4" /> Effacer les terminés
          </Button>
        )}
      </div>

      {items.length === 0 ? (
        <div className="mt-16 flex flex-col items-center gap-2 text-center text-muted-foreground">
          <FileVideo className="h-10 w-10" />
          <p className="text-sm">Aucun téléchargement</p>
          <p className="text-xs">Analyse une URL depuis l’accueil pour commencer.</p>
        </div>
      ) : (
        <div className="mt-6 flex flex-col gap-2">
          {items.map((item) => (
            <Row key={item.id} item={item} />
          ))}
        </div>
      )}
    </div>
  )
}
