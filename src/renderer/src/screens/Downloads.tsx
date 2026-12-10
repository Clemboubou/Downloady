import { memo, useEffect, useId, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import {
  Pause,
  Play,
  X,
  RotateCcw,
  FolderOpen,
  FileVideo,
  ListX,
  Link,
  Copy,
  ExternalLink,
  type LucideIcon
} from 'lucide-react'
import { Button } from '@components/ui/button'
import { cn, formatBytes, formatSpeed, formatEta, ipcErrorMessage, realExt } from '@lib/utils'
import { isActiveStatus, selectItem, useDownloads } from '../stores/useDownloads'
import { openFilePath, showFilePath, useUI } from '../stores/useUI'
import type { DownloadItem, DownloadStatus } from '../../../shared/ipc'

type Filter = 'all' | 'active' | 'completed' | 'error'

const FILTERS: Filter[] = ['all', 'active', 'completed', 'error']

/** Lignes montées d'un coup : l'historique peut compter des centaines d'entrées. */
const PAGE_SIZE = 50

/**
 * Un mot par état, coloré seulement pour l'échec et la réussite. « En cours »
 * n'a pas de mot : c'est la barre de progression qui le dit.
 */
const STATUS_WORD: Record<DownloadStatus, string | null> = {
  pending: 'text-muted-foreground',
  downloading: null,
  paused: 'text-muted-foreground',
  processing: 'text-muted-foreground',
  completed: 'text-success',
  error: 'text-destructive'
}

function matches(filter: Filter, status: DownloadStatus): boolean {
  if (filter === 'all') return true
  if (filter === 'active') return isActiveStatus(status)
  return status === filter
}

/**
 * Première ligne utile d'une erreur yt-dlp, sans le préfixe « ERROR: ».
 * Le détail complet reste disponible en infobulle et à la copie.
 */
function shortError(message: string | null): string | null {
  const line = (message ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0)
  return line ? line.replace(/^ERROR:\s*/i, '') : null
}

function IconButton({
  icon: Icon,
  label,
  onClick
}: {
  icon: LucideIcon
  label: string
  onClick: () => void
}): React.JSX.Element {
  return (
    <Button variant="ghost" size="icon" onClick={onClick} title={label} aria-label={label}>
      <Icon className="h-4 w-4" strokeWidth={1.75} aria-hidden />
    </Button>
  )
}

function Thumbnail({ src }: { src: string | null }): React.JSX.Element {
  // Miniature expirée ou bloquée : on retombe sur l'icône plutôt que sur
  // l'image cassée du navigateur.
  const [broken, setBroken] = useState(false)
  useEffect(() => setBroken(false), [src])
  return (
    <div className="flex aspect-video w-24 shrink-0 items-center justify-center overflow-hidden rounded-md bg-muted">
      {src && !broken ? (
        <img
          src={src}
          alt=""
          loading="lazy"
          className="h-full w-full object-cover"
          onError={() => setBroken(true)}
        />
      ) : (
        <FileVideo className="h-4 w-4 text-muted-foreground" strokeWidth={1.75} aria-hidden />
      )}
    </div>
  )
}

function ProgressBar({
  item,
  label,
  status
}: {
  item: DownloadItem
  label: string
  status: string
}): React.JSX.Element {
  // La fusion ffmpeg n'a pas de pourcentage : barre pleine, et pas de
  // aria-valuenow (c'est ce qui signale une progression indéterminée).
  const indeterminate = item.status === 'processing'
  const value = Math.min(100, Math.max(0, Math.round(item.progress)))
  // Annonce par paliers de 10 % : le texte ne change (donc n'est relu) qu'à
  // chaque palier ou changement d'état, pas à chaque pour cent.
  const step = Math.floor(value / 10) * 10
  return (
    <>
      <div
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={indeterminate ? undefined : value}
        className="mt-2 h-1 overflow-hidden rounded-full bg-muted"
      >
        <div
          className={cn(
            'h-full rounded-full',
            // En pause : la barre garde sa longueur mais perd l'accent.
            item.status === 'paused' ? 'bg-muted-foreground' : 'bg-primary'
          )}
          style={{ width: indeterminate ? '100%' : `${value}%` }}
        />
      </div>
      <span className="sr-only" aria-live="polite">
        {indeterminate ? status : `${status} · ${step}\u00a0%`}
      </span>
    </>
  )
}

/**
 * Une ligne s'abonne à SA donnée : un tick de progression ne re-rend que la
 * ligne concernée, pas la liste.
 */
const Row = memo(function Row({ id }: { id: string }): React.JSX.Element | null {
  const { t, i18n } = useTranslation('downloads')
  const item = useDownloads(useMemo(() => selectItem(id), [id]))
  const [confirming, setConfirming] = useState(false)
  const confirmId = useId()

  const status = item?.status
  // La demande de confirmation ne survit pas à un changement d'état (le
  // téléchargement a pu se terminer entre-temps).
  useEffect(() => setConfirming(false), [status])

  if (!item) return null

  const { pause, resume, cancel, retry, remove } = useDownloads.getState()
  const wordClass = STATUS_WORD[item.status]
  const active = isActiveStatus(item.status)
  const error = item.status === 'error' ? (shortError(item.errorMessage) ?? t('error_unknown')) : null
  // Annuler jette les données déjà reçues : on ne demande confirmation que
  // lorsqu'il y a réellement quelque chose à perdre.
  const destructive = item.status !== 'completed' && (item.progress > 0 || item.status === 'processing')

  const copy = (text: string): void => {
    const { notify } = useUI.getState()
    navigator.clipboard.writeText(text).then(
      () => notify(t('copied'), 'success'),
      () => notify(t('copy_failed'), 'error')
    )
  }

  const details: string[] = []
  if (item.status === 'downloading' || item.status === 'paused') {
    details.push(`${Math.round(item.progress)}\u00a0%`)
    if (item.totalBytes)
      details.push(
        t('bytes_of', {
          done: formatBytes(item.downloadedBytes),
          total: formatBytes(item.totalBytes)
        })
      )
  }
  if (item.status === 'downloading') {
    if (item.speed) details.push(formatSpeed(item.speed))
    if (item.eta) details.push(t('eta_left', { eta: formatEta(item.eta) }))
  }
  if (error) details.push(error)
  if (item.status === 'completed') {
    details.push(realExt(item.filePath, item.ext).toUpperCase())
    if (item.completedAt)
      details.push(
        new Date(item.completedAt).toLocaleString(i18n.language, {
          day: 'numeric',
          month: 'short',
          hour: '2-digit',
          minute: '2-digit'
        })
      )
  }

  return (
    <li
      className="group flex items-center gap-3 p-3"
      onKeyDown={(e) => {
        if (e.key === 'Escape') setConfirming(false)
      }}
    >
      <Thumbnail src={item.thumbnail} />

      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-semibold" title={item.title}>
          {item.title}
        </p>
        {confirming ? (
          <p id={confirmId} className="mt-1 truncate text-xs">
            {t('confirm_text')}
          </p>
        ) : (
          <p
            className="mt-1 truncate text-xs text-muted-foreground"
            title={error ? (item.errorMessage ?? error) : undefined}
          >
            {wordClass && <span className={wordClass}>{t(`status_${item.status}`)}</span>}
            {wordClass && details.length > 0 && ' · '}
            {details.join(' · ')}
          </p>
        )}
        {active && (
          <ProgressBar
            item={item}
            label={t('progress_label', { title: item.title })}
            status={t(`status_${item.status}`)}
          />
        )}
      </div>

      {confirming ? (
        <div className="flex shrink-0 items-center gap-2">
          {/* Focus sur le choix sans risque : Entrée deux fois ne détruit rien. */}
          <Button
            variant="outline"
            size="sm"
            autoFocus
            aria-describedby={confirmId}
            onClick={() => setConfirming(false)}
          >
            {t('confirm_keep')}
          </Button>
          <Button
            variant="destructive"
            size="sm"
            aria-describedby={confirmId}
            onClick={() => cancel(item.id)}
          >
            {t('confirm_cancel')}
          </Button>
        </div>
      ) : (
        <div className="flex shrink-0 items-center">
          {/* Actions secondaires : au survol ou au focus clavier de la ligne. */}
          <div className="flex items-center opacity-0 group-focus-within:opacity-100 group-hover:opacity-100">
            {item.status === 'error' && item.errorMessage && (
              <IconButton
                icon={Copy}
                label={t('copy_error')}
                onClick={() => copy(item.errorMessage ?? '')}
              />
            )}
            {item.status === 'completed' && item.filePath && (
              <IconButton
                icon={FolderOpen}
                label={t('show_in_folder')}
                onClick={() => showFilePath(item.filePath ?? '')}
              />
            )}
            <IconButton icon={Link} label={t('copy_url')} onClick={() => copy(item.url)} />
            {item.status === 'completed' ? (
              <IconButton icon={X} label={t('remove')} onClick={() => remove(item.id)} />
            ) : (
              <IconButton
                icon={X}
                label={active ? t('cancel') : t('remove')}
                onClick={() => (destructive ? setConfirming(true) : cancel(item.id))}
              />
            )}
          </div>

          {/* Action principale de l'état : toujours visible. */}
          {(item.status === 'downloading' || item.status === 'pending') && (
            <IconButton icon={Pause} label={t('pause')} onClick={() => pause(item.id)} />
          )}
          {item.status === 'paused' && (
            <IconButton icon={Play} label={t('resume')} onClick={() => resume(item.id)} />
          )}
          {/* Une conversion/découpe ne se relance pas par yt-dlp : la file l'ignore. */}
          {item.status === 'error' &&
            !['convert', 'trim', 'compress'].includes(item.actionType) && (
              <IconButton icon={RotateCcw} label={t('retry')} onClick={() => retry(item.id)} />
            )}
          {item.status === 'completed' && item.filePath && (
            <IconButton
              icon={ExternalLink}
              label={t('open')}
              onClick={() => openFilePath(item.filePath ?? '')}
            />
          )}
        </div>
      )}
    </li>
  )
})

/**
 * Synthèse de la file. Composant à part : le débit change à chaque tick, seul
 * ce texte doit être re-rendu.
 */
function Summary(): React.JSX.Element | null {
  const { t } = useTranslation('downloads')
  const { running, queued, speed, eta } = useDownloads(
    useShallow((s) => {
      let running = 0
      let queued = 0
      let speed = 0
      let remaining = 0
      let known = true
      for (const i of s.items) {
        if (i.status === 'pending') queued++
        else if (i.status === 'processing') running++
        else if (i.status === 'downloading') {
          running++
          speed += i.speed ?? 0
          if (i.totalBytes) remaining += Math.max(0, i.totalBytes - i.downloadedBytes)
          else known = false
        }
      }
      // Temps global seulement s'il est défendable : tailles connues et rien en
      // attente (la taille d'un job pas encore démarré est inconnue).
      const eta =
        known && queued === 0 && speed > 0 && remaining > 0 ? Math.round(remaining / speed) : null
      return { running, queued, speed: Math.round(speed), eta }
    })
  )

  const parts: string[] = []
  if (running > 0) parts.push(t('summary_running', { n: running }))
  if (queued > 0) parts.push(t('summary_queued', { n: queued }))
  if (speed > 0) parts.push(formatSpeed(speed))
  if (eta) parts.push(t('eta_left', { eta: formatEta(eta) }))
  if (parts.length === 0) return null

  return <p className="mt-1 text-xs text-muted-foreground">{parts.join(' · ')}</p>
}

function List({ filter }: { filter: Filter }): React.JSX.Element {
  const { t } = useTranslation('downloads')
  // Tableau d'identifiants comparé en surface : la liste n'est re-rendue que
  // lorsqu'une ligne apparaît, disparaît ou change de filtre — pas à chaque
  // pourcentage.
  const ids = useDownloads(
    useShallow((s) => s.items.filter((i) => matches(filter, i.status)).map((i) => i.id))
  )
  const [limit, setLimit] = useState(PAGE_SIZE)
  useEffect(() => setLimit(PAGE_SIZE), [filter])

  if (ids.length === 0) {
    return <p className="mt-3 text-sm text-muted-foreground">{t('filter_empty')}</p>
  }

  return (
    <>
      <ul className="mt-3 divide-y divide-border rounded-lg border border-border bg-card">
        {ids.slice(0, limit).map((id) => (
          <Row key={id} id={id} />
        ))}
      </ul>
      {ids.length > limit && (
        <Button
          variant="outline"
          size="sm"
          className="mt-3"
          onClick={() => setLimit((n) => n + PAGE_SIZE)}
        >
          {t('show_more', { n: ids.length - limit })}
        </Button>
      )}
    </>
  )
}

export function Downloads(): React.JSX.Element {
  const { t } = useTranslation('downloads')
  const [filter, setFilter] = useState<Filter>('all')
  // Uniquement des compteurs : ils ne bougent pas pendant qu'une barre avance.
  const counts = useDownloads(
    useShallow((s) => {
      const c = { all: s.items.length, active: 0, completed: 0, error: 0, pausable: 0, paused: 0 }
      for (const i of s.items) {
        if (isActiveStatus(i.status)) c.active++
        if (i.status === 'completed') c.completed++
        else if (i.status === 'error') c.error++
        else if (i.status === 'paused') c.paused++
        else if (i.status === 'pending' || i.status === 'downloading') c.pausable++
      }
      return c
    })
  )

  // Le main ne signale pas les suppressions (fichier effacé depuis « Mes
  // fichiers », nettoyage) : on se recale sur lui à chaque ouverture de l'écran.
  useEffect(() => {
    useDownloads.getState().refresh()
  }, [])

  const { pauseAll, resumeAll, retryFailed, clearCompleted } = useDownloads.getState()

  const openDir = (): void => {
    // Comme shell.openPath : ne lève pas, renvoie un message en cas d'échec.
    window.downloady.system.openDownloadDir().then(
      (message) => {
        if (message) useUI.getState().setNotice(t('open_dir_failed', { message }))
      },
      (e) => useUI.getState().setNotice(t('open_dir_failed', { message: ipcErrorMessage(e) }))
    )
  }

  return (
    <div className="w-full max-w-[52rem]">
      <header className="mb-5">
        <div className="flex min-h-8 items-center justify-between gap-4">
          <h1 className="text-xl">{t('title')}</h1>
          <div className="flex shrink-0 items-center">
            {counts.pausable > 0 && (
              <IconButton icon={Pause} label={t('pause_all')} onClick={pauseAll} />
            )}
            {counts.paused > 0 && (
              <IconButton icon={Play} label={t('resume_all')} onClick={resumeAll} />
            )}
            {counts.error > 0 && (
              <IconButton icon={RotateCcw} label={t('retry_failed')} onClick={retryFailed} />
            )}
            {counts.completed > 0 && (
              <IconButton icon={ListX} label={t('clear_completed')} onClick={clearCompleted} />
            )}
            <IconButton icon={FolderOpen} label={t('open_dir')} onClick={openDir} />
          </div>
        </div>
        <Summary />
      </header>

      {counts.all === 0 ? (
        <div className="flex flex-col items-start gap-3">
          <p className="text-sm text-muted-foreground">{t('empty_title')}</p>
          <Button onClick={() => useUI.getState().setScreen('home')}>{t('empty_action')}</Button>
        </div>
      ) : (
        <>
          <div
            role="group"
            aria-label={t('filters')}
            className="inline-flex rounded-md border border-input p-0.5"
          >
            {FILTERS.map((f) => (
              <button
                key={f}
                type="button"
                aria-pressed={filter === f}
                onClick={() => setFilter(f)}
                className={cn(
                  'no-drag inline-flex h-7 items-center gap-1.5 rounded-[3px] px-2.5 text-sm transition-colors duration-100',
                  filter === f ? 'bg-accent font-semibold' : 'hover:bg-muted'
                )}
              >
                {t(`filter_${f}`)}
                <span className="font-normal text-muted-foreground">{counts[f]}</span>
              </button>
            ))}
          </div>
          <List filter={filter} />
        </>
      )}
    </div>
  )
}
