import { useEffect, useState } from 'react'
import { Loader2, Download, CheckCircle2 } from 'lucide-react'
import { Button } from '@components/ui/button'
import { formatBytes } from '@lib/utils'

interface BinProgress {
  binary: string
  phase: 'download' | 'extract' | 'done'
  received?: number
  total?: number | null
}

/** Écran de premier lancement : télécharge yt-dlp + ffmpeg. */
export function Setup({ onReady }: { onReady: () => void }): React.JSX.Element {
  const [installing, setInstalling] = useState(false)
  const [progress, setProgress] = useState<BinProgress | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const unsub = window.downloady.events.onBinProgress((raw) => setProgress(raw as BinProgress))
    return unsub
  }, [])

  const install = async (): Promise<void> => {
    setInstalling(true)
    setError(null)
    try {
      const status = await window.downloady.binaries.ensure()
      // Deno est optionnel : yt-dlp, ffmpeg ET ffprobe sont indispensables.
      const ok = status
        .filter((s) => s.name === 'yt-dlp' || s.name === 'ffmpeg' || s.name === 'ffprobe')
        .every((s) => s.installed)
      if (ok) onReady()
      else setError('Certains composants n’ont pas pu être installés.')
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Échec de l’installation')
    } finally {
      setInstalling(false)
    }
  }

  const pct =
    progress?.received && progress?.total
      ? Math.round((progress.received / progress.total) * 100)
      : null

  return (
    <div className="flex h-full flex-col items-center justify-center gap-6 p-8 text-center">
      <div className="max-w-md">
        <h1 className="text-2xl font-semibold">Bienvenue dans Downloady</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          Downloady utilise <span className="font-medium text-foreground">yt-dlp</span> et{' '}
          <span className="font-medium text-foreground">ffmpeg</span>. Ils sont téléchargés une seule
          fois (~70 Mo), en dehors de l’application.
        </p>
      </div>

      {!installing && !error && (
        <Button onClick={install} size="default">
          <Download className="h-4 w-4" /> Installer les composants
        </Button>
      )}

      {installing && (
        <div className="w-full max-w-sm">
          <div className="mb-2 flex items-center justify-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            {progress?.binary
              ? progress.phase === 'extract'
                ? `Extraction de ${progress.binary}…`
                : progress.phase === 'done'
                  ? `${progress.binary} prêt`
                  : `Téléchargement de ${progress.binary}…`
              : 'Préparation…'}
          </div>
          <div className="h-2 overflow-hidden rounded-full bg-muted">
            <div
              className="h-full bg-primary transition-all"
              style={{ width: pct !== null ? `${pct}%` : '40%' }}
            />
          </div>
          {progress?.received != null && (
            <div className="mt-1 text-xs text-muted-foreground">
              {formatBytes(progress.received)}
              {progress.total ? ` / ${formatBytes(progress.total)}` : ''}
            </div>
          )}
        </div>
      )}

      {error && (
        <div className="flex flex-col items-center gap-3">
          <p className="max-w-md text-sm text-destructive">{error}</p>
          <Button onClick={install} variant="outline">
            Réessayer
          </Button>
        </div>
      )}

      <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <CheckCircle2 className="h-3.5 w-3.5" /> 100 % local — aucun compte requis
      </p>
    </div>
  )
}
