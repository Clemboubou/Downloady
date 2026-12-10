import { useEffect, useMemo, useReducer, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  ArrowRightLeft,
  Ellipsis,
  Film,
  FolderOpen,
  LoaderCircle,
  Music,
  Scissors,
  Search,
  Shrink,
  X
} from 'lucide-react'
import { Button } from '@components/ui/button'
import { cn, formatBytes, formatEta, realExt } from '@lib/utils'
import { COMPRESS_MIN_BYTES, planCompression } from '../../../shared/compress'
import { useDownloads } from '../stores/useDownloads'
import { openFilePath, reportIpcError, showFilePath, useUI } from '../stores/useUI'
import type { ConvertTarget, DownloadItem, MediaProbe } from '../../../shared/ipc'

type Kind = 'video' | 'audio'
type KindFilter = 'all' | Kind
type SortKey = 'date' | 'name' | 'size'
/** undefined = pas encore sondé ; null = fichier absent du disque. */
type ProbeState = MediaProbe | null | undefined

const AUDIO_EXT = new Set(['mp3', 'm4a', 'aac', 'opus', 'oga', 'ogg', 'wav', 'flac'])
const CODEC_LABELS: Record<string, string> = {
  h264: 'H.264',
  hevc: 'H.265',
  vp9: 'VP9',
  vp8: 'VP8',
  av1: 'AV1',
  aac: 'AAC',
  mp3: 'MP3',
  opus: 'Opus',
  vorbis: 'Vorbis',
  flac: 'FLAC'
}

function codecLabel(codec: string | null): string | null {
  if (!codec) return null
  if (codec.startsWith('pcm_')) return 'PCM'
  return CODEC_LABELS[codec] ?? codec.toUpperCase()
}

const videoOk = (c: string | null): boolean => !c || c === 'h264'
const audioOk = (c: string | null): boolean =>
  !c || c === 'aac' || c === 'mp3' || c.startsWith('pcm_')

/** Importable tel quel dans Vegas/Audacity ? null tant que les codecs sont inconnus. */
function isEditReady(p: ProbeState): boolean | null {
  if (!p || (!p.vcodec && !p.acodec)) return null
  return videoOk(p.vcodec) && audioOk(p.acodec)
}

/** Codecs fautifs, pour dire POURQUOI le fichier n'est pas compatible. */
function badCodecs(p: MediaProbe): string {
  return [videoOk(p.vcodec) ? null : codecLabel(p.vcodec), audioOk(p.acodec) ? null : codecLabel(p.acodec)]
    .filter(Boolean)
    .join(' + ')
}

function kindOf(item: DownloadItem, ext: string, p: ProbeState): Kind {
  // Les codecs réels priment : un .webm peut très bien n'être que de l'audio.
  if (p && (p.vcodec || p.acodec)) return p.vcodec ? 'video' : 'audio'
  return item.actionType === 'audio' || AUDIO_EXT.has(ext) ? 'audio' : 'video'
}

/** « 1:05 », « 1:02:03 », avec un dixième seulement s'il est significatif. */
function formatTime(s: number): string {
  const total = Math.max(0, Math.round(s * 10) / 10)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const sec = Math.round((total % 60) * 10) / 10
  const secTxt = (Number.isInteger(sec) ? String(sec) : sec.toFixed(1)).padStart(
    Number.isInteger(sec) ? 2 : 4,
    '0'
  )
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${secTxt}` : `${m}:${secTxt}`
}

/** Accepte « 90 », « 1:30 », « 1:02:03 », « 1:30,5 ». null si la saisie est invalide. */
function parseTime(txt: string): number | null {
  const v = txt.trim().replace(',', '.')
  if (!/^\d+(:\d{1,2}){0,2}(\.\d+)?$/.test(v)) return null
  const parts = v.split(':').map(Number)
  // Au-delà du premier champ, 75 secondes ou 75 minutes est une faute de frappe.
  if (parts.slice(1).some((n) => n >= 60)) return null
  return parts.reduce((acc, n) => acc * 60 + n, 0)
}

function useEscape(onClose: () => void): void {
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])
}

/**
 * Sonde les fichiers en arrière-plan (deux à la fois : ffprobe est un process
 * par fichier). Sert à la fois aux détails affichés et à repérer les fichiers
 * disparus du disque, que le renderer en bac à sable ne peut pas tester seul.
 */
function useProbes(ids: string[]): Map<string, MediaProbe | null> {
  const cache = useRef(new Map<string, MediaProbe | null>())
  const [, refresh] = useReducer((n: number) => n + 1, 0)
  const key = ids.join('|')

  useEffect(() => {
    let active = true
    const queue = ids.filter((id) => !cache.current.has(id))
    const worker = async (): Promise<void> => {
      while (active) {
        const id = queue.shift()
        if (id === undefined) return
        // Échec IPC ≠ fichier absent : on ne mémorise rien, la ligne reste neutre.
        const p = await window.downloady.media.probe(id).catch(() => undefined)
        if (p === undefined) continue
        cache.current.set(id, p)
        refresh()
      }
    }
    void worker()
    void worker()
    return () => {
      active = false
    }
    // `key` résume `ids` : dépendre du tableau relancerait l'effet à chaque rendu.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])

  return cache.current
}

const ICON = { className: 'h-4 w-4', strokeWidth: 1.75 } as const
/** Champ de la charte (saisie, liste déroulante). */
const FIELD = 'h-8 rounded-md border border-input bg-card px-2.5 text-sm'
const MENU_ITEM =
  'flex w-full items-baseline justify-between gap-3 px-3 py-1.5 text-left text-sm transition-colors duration-100 hover:bg-muted'

function Modal({
  title,
  onClose,
  children
}: {
  title: string
  onClose: () => void
  children: React.ReactNode
}): React.JSX.Element {
  const { t } = useTranslation('files')
  useEscape(onClose)
  return (
    <div
      className="no-drag fixed inset-0 z-50 flex items-center justify-center bg-background/80 p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="w-full max-w-sm rounded-xl border border-border bg-popover p-4 text-popover-foreground shadow-lg"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-3 flex items-center justify-between gap-3">
          <h2 className="text-sm font-semibold">{title}</h2>
          <Button
            variant="ghost"
            size="icon"
            title={t('close')}
            aria-label={t('close')}
            onClick={onClose}
          >
            <X {...ICON} />
          </Button>
        </div>
        {children}
      </div>
    </div>
  )
}

function TrimModal({
  item,
  duration,
  onClose
}: {
  item: DownloadItem
  /** Durée réelle du fichier ; null si elle n'a pas pu être lue. */
  duration: number | null
  onClose: () => void
}): React.JSX.Element {
  const { t } = useTranslation('files')
  const [startTxt, setStartTxt] = useState('0:00')
  // Arrondi vers le bas : une fin arrondie au-dessus dépasserait le fichier.
  const [endTxt, setEndTxt] = useState(() =>
    formatTime(duration !== null ? Math.floor(duration * 10) / 10 : 30)
  )
  const [fadeInTxt, setFadeInTxt] = useState('0')
  const [fadeOutTxt, setFadeOutTxt] = useState('0')

  const start = parseTime(startTxt)
  const end = parseTime(endTxt)
  const fade = (txt: string): number | null => {
    const n = txt.trim() === '' ? 0 : Number(txt.replace(',', '.'))
    return Number.isFinite(n) && n >= 0 ? n : null
  }
  const fadeIn = fade(fadeInTxt)
  const fadeOut = fade(fadeOutTxt)

  let error: string | null = null
  if (start === null || end === null) error = t('err_time')
  else if (duration !== null && start >= duration) error = t('err_start_over')
  else if (duration !== null && end > duration + 0.05)
    error = t('err_end_over', { duration: formatTime(duration) })
  else if (end <= start) error = t('err_end_before')
  else if (fadeIn === null || fadeOut === null) error = t('err_fade')
  else if (fadeIn + fadeOut > end - start) error = t('err_fade_long')

  const valid = error === null && start !== null && end !== null
  const run = (): void => {
    if (!valid || fadeIn === null || fadeOut === null) return
    // Sans ce catch, un ffmpeg introuvable ou une source disparue ne produisait
    // aucun message : la fenêtre se fermait, rien ne se passait.
    window.downloady.media
      .trim(item.id, { start, end, fadeIn, fadeOut })
      .catch((e) => reportIpcError(t('err_trim'), e))
    onClose()
  }

  const field = cn(FIELD, 'w-full')
  const label = 'flex flex-col gap-1 text-xs text-muted-foreground'

  return (
    <Modal title={t('trim_title')} onClose={onClose}>
      <p className="mb-3 truncate text-xs text-muted-foreground" title={item.title}>
        {item.title}
      </p>

      {duration !== null && valid && (
        // Repère visuel de l'extrait dans le fichier entier.
        <div className="mb-4 h-1 overflow-hidden rounded-full bg-muted">
          <div
            className="h-full rounded-full bg-primary"
            style={{
              marginLeft: `${(start / duration) * 100}%`,
              width: `${Math.max(1, ((Math.min(end, duration) - start) / duration) * 100)}%`
            }}
          />
        </div>
      )}

      <form
        onSubmit={(e) => {
          e.preventDefault()
          run()
        }}
      >
        <div className="grid grid-cols-2 gap-3">
          <label className={label}>
            {t('trim_start')}
            <input
              autoFocus
              className={field}
              value={startTxt}
              placeholder={t('trim_time_hint')}
              onChange={(e) => setStartTxt(e.target.value)}
            />
          </label>
          <label className={label}>
            {t('trim_end')}
            <input
              className={field}
              value={endTxt}
              placeholder={t('trim_time_hint')}
              onChange={(e) => setEndTxt(e.target.value)}
            />
          </label>
          <label className={label}>
            {t('trim_fade_in')}
            <input
              inputMode="decimal"
              className={field}
              value={fadeInTxt}
              onChange={(e) => setFadeInTxt(e.target.value)}
            />
          </label>
          <label className={label}>
            {t('trim_fade_out')}
            <input
              inputMode="decimal"
              className={field}
              value={fadeOutTxt}
              onChange={(e) => setFadeOutTxt(e.target.value)}
            />
          </label>
        </div>

        <p
          className={cn('mt-3 min-h-4 text-xs', error ? 'text-destructive' : 'text-muted-foreground')}
          role={error ? 'alert' : undefined}
        >
          {error ??
            [
              valid ? t('trim_length', { duration: formatTime(end - start) }) : null,
              duration !== null ? t('trim_total', { duration: formatTime(duration) }) : null
            ]
              .filter(Boolean)
              .join(' · ')}
        </p>

        <div className="mt-4 flex justify-end gap-2">
          <Button type="button" variant="ghost" size="sm" onClick={onClose}>
            {t('cancel')}
          </Button>
          <Button type="submit" size="sm" disabled={!valid}>
            {t('trim_run')}
          </Button>
        </div>
      </form>
    </Modal>
  )
}

/** 1 Go si le fichier le dépasse largement, sinon la moitié de sa taille en Mo. */
function tailleParDefaut(taille: number | null | undefined): { valeur: string; unite: 'mo' | 'go' } {
  if (!taille || taille > 1.2e9) return { valeur: '1', unite: 'go' }
  return { valeur: String(Math.max(1, Math.round(taille / 2e6))), unite: 'mo' }
}

function CompressModal({
  item,
  probe,
  onClose
}: {
  item: DownloadItem
  probe: ProbeState
  onClose: () => void
}): React.JSX.Element {
  const { t } = useTranslation('files')
  const [defaut] = useState(() => tailleParDefaut(probe?.sizeBytes))
  const [valeur, setValeur] = useState(defaut.valeur)
  const [unite, setUnite] = useState(defaut.unite)

  const nombre = Number(valeur.trim().replace(',', '.'))
  const cible = Number.isFinite(nombre) ? nombre * (unite === 'go' ? 1e9 : 1e6) : 0
  const lisible = !!(probe?.vcodec && probe.width && probe.height && probe.durationSec)
  const plan =
    lisible && probe
      ? planCompression(
          {
            durationSec: probe.durationSec as number,
            width: probe.width as number,
            height: probe.height as number,
            fps: probe.fps,
            hasAudio: probe.acodec !== null
          },
          cible
        )
      : null

  let error: string | null = null
  if (probe !== undefined && !lisible) error = t('err_compress_probe')
  else if (cible < COMPRESS_MIN_BYTES) error = t('err_compress_size')
  else if (probe?.sizeBytes && cible >= probe.sizeBytes) error = t('err_compress_bigger')
  else if (lisible && !plan) error = t('err_compress_small')

  const valid = error === null && plan !== null
  const run = (): void => {
    if (!valid) return
    window.downloady.media.compress(item.id, cible).catch((e) => reportIpcError(t('err_compress'), e))
    onClose()
  }

  const source = probe
    ? [
        probe.sizeBytes ? formatBytes(probe.sizeBytes) : null,
        probe.durationSec ? formatTime(Math.round(probe.durationSec)) : null,
        probe.height ? `${probe.height}p` : null
      ]
        .filter(Boolean)
        .join(' · ')
    : ''

  return (
    <Modal title={t('compress')} onClose={onClose}>
      <p className="truncate text-sm" title={item.title}>
        {item.title}
      </p>
      <p className="mb-4 min-h-4 text-xs text-muted-foreground">
        {probe === undefined ? t('info_loading') : source}
      </p>

      <form
        onSubmit={(e) => {
          e.preventDefault()
          run()
        }}
      >
        <div className="flex items-end gap-2">
          <label className="flex flex-1 flex-col gap-1 text-xs text-muted-foreground">
            {t('compress_target')}
            <input
              autoFocus
              inputMode="decimal"
              className={cn(FIELD, 'w-full')}
              value={valeur}
              onChange={(e) => setValeur(e.target.value)}
            />
          </label>
          <select
            aria-label={t('compress_unit')}
            className={FIELD}
            value={unite}
            onChange={(e) => setUnite(e.target.value as 'mo' | 'go')}
          >
            <option value="mo">Mo</option>
            <option value="go">Go</option>
          </select>
        </div>

        <p
          className={cn('mt-3 min-h-4 text-xs', error ? 'text-destructive' : 'text-muted-foreground')}
          role={error ? 'alert' : undefined}
        >
          {error ??
            (plan
              ? t('compress_result', {
                  height: plan.height,
                  rate: (plan.videoKbps / 1000).toFixed(1)
                })
              : '')}
        </p>
        <p className="mt-1 text-xs text-muted-foreground">{t('compress_note')}</p>

        <div className="mt-4 flex justify-end gap-2">
          <Button type="button" variant="ghost" size="sm" onClick={onClose}>
            {t('cancel')}
          </Button>
          <Button type="submit" size="sm" disabled={!valid}>
            {t('compress')}
          </Button>
        </div>
      </form>
    </Modal>
  )
}

function DeleteModal({
  item,
  onClose,
  onTrash,
  onRemove
}: {
  item: DownloadItem
  onClose: () => void
  onTrash: () => void
  onRemove: () => void
}): React.JSX.Element {
  const { t } = useTranslation('files')
  return (
    <Modal title={t('delete_title')} onClose={onClose}>
      <p className="truncate text-sm" title={item.title}>
        {item.title}
      </p>
      <p className="mt-1 text-xs text-muted-foreground">{t('delete_hint')}</p>
      <div className="mt-4 flex flex-wrap justify-end gap-2">
        <Button variant="ghost" size="sm" onClick={onClose}>
          {t('cancel')}
        </Button>
        <Button variant="outline" size="sm" onClick={onRemove}>
          {t('remove_from_list')}
        </Button>
        <Button variant="destructive" size="sm" autoFocus onClick={onTrash}>
          {t('delete_confirm')}
        </Button>
      </div>
    </Modal>
  )
}

/** Surface flottante ancrée sous son bouton ; se ferme au clic extérieur et à Échap. */
function Menu({
  onClose,
  children
}: {
  onClose: () => void
  children: React.ReactNode
}): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  useEscape(onClose)
  useEffect(() => {
    const onDown = (e: MouseEvent): void => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose()
    }
    // Au prochain tour : le clic qui ouvre le menu ne doit pas le refermer.
    const id = window.setTimeout(() => document.addEventListener('mousedown', onDown), 0)
    return () => {
      window.clearTimeout(id)
      document.removeEventListener('mousedown', onDown)
    }
  }, [onClose])

  return (
    <div
      ref={ref}
      role="menu"
      className="absolute right-0 top-full z-20 mt-1 w-48 overflow-hidden rounded-xl border border-border bg-popover py-1 text-popover-foreground shadow-lg"
    >
      {children}
    </div>
  )
}

/** Menu des formats de sortie proposés pour un fichier. */
function ConvertMenu({
  targets,
  onPick,
  onClose
}: {
  targets: ConvertTarget[]
  onPick: (target: ConvertTarget) => void
  onClose: () => void
}): React.JSX.Element {
  const { t } = useTranslation('files')
  const hint = (target: ConvertTarget): string =>
    target === 'mp4'
      ? t('convert_hint_video')
      : target === 'wav'
        ? t('convert_hint_wav')
        : t('convert_hint_audio')

  return (
    <Menu onClose={onClose}>
      {targets.map((target) => (
        <button key={target} role="menuitem" onClick={() => onPick(target)} className={MENU_ITEM}>
          <span>{target.toUpperCase()}</span>
          <span className="text-xs text-muted-foreground">{hint(target)}</span>
        </button>
      ))}
    </Menu>
  )
}

function InfoPanel({
  item,
  probe,
  kind,
  onConvert
}: {
  item: DownloadItem
  probe: ProbeState
  kind: Kind
  onConvert: (target: ConvertTarget) => void
}): React.JSX.Element {
  const { t, i18n } = useTranslation('files')
  if (probe === undefined) {
    return <p className="text-xs text-muted-foreground">{t('info_loading')}</p>
  }
  const date = new Date(item.completedAt ?? item.createdAt).toLocaleDateString(i18n.language, {
    day: 'numeric',
    month: 'short',
    year: 'numeric'
  })
  const rows: Array<[string, string | null]> = probe
    ? [
        [t('info_duration'), probe.durationSec ? formatTime(Math.round(probe.durationSec)) : null],
        [
          t('info_resolution'),
          probe.width && probe.height
            ? `${probe.width}×${probe.height}${probe.fps ? ` · ${t('fps', { fps: probe.fps })}` : ''}`
            : null
        ],
        [t('info_video'), codecLabel(probe.vcodec)],
        [t('info_audio'), codecLabel(probe.acodec)],
        [t('info_bitrate'), probe.bitrateKbps ? `${probe.bitrateKbps} kb/s` : null],
        [t('info_size'), probe.sizeBytes ? formatBytes(probe.sizeBytes) : null],
        [t('info_date'), date]
      ]
    : [[t('info_date'), date]]
  const shown = rows.filter((r): r is [string, string] => r[1] !== null)
  const ready = isEditReady(probe)
  const fix: ConvertTarget = kind === 'video' ? 'mp4' : 'mp3'

  return (
    <>
      <dl className="grid grid-cols-[6rem_1fr] gap-x-4 gap-y-1 text-xs">
        {shown.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-muted-foreground">{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      {probe && ready === null && (
        <p className="mt-2 text-xs text-muted-foreground">{t('info_unavailable')}</p>
      )}
      {probe && ready === false && (
        <div className="mt-2 flex flex-wrap items-center gap-3">
          <p className="text-xs text-warning">{t('compat_fix', { codecs: badCodecs(probe) })}</p>
          <Button variant="outline" size="sm" onClick={() => onConvert(fix)}>
            {t('convert_to', { format: fix.toUpperCase() })}
          </Button>
        </div>
      )}
    </>
  )
}

function Thumb({ item, kind, dim }: { item: DownloadItem; kind: Kind; dim?: boolean }): React.JSX.Element {
  // Miniature distante : hors ligne ou expirée, on retombe sur l'icône.
  const [broken, setBroken] = useState(false)
  const Icon = kind === 'audio' ? Music : Film
  return (
    <div
      className={cn(
        'flex h-10 w-16 shrink-0 items-center justify-center overflow-hidden rounded-md bg-muted',
        dim && 'opacity-40'
      )}
    >
      {item.thumbnail && !broken ? (
        <img
          src={item.thumbnail}
          alt=""
          className="h-full w-full object-cover"
          onError={() => setBroken(true)}
        />
      ) : (
        <Icon {...ICON} className="h-4 w-4 text-muted-foreground" />
      )}
    </div>
  )
}

/** Conversion ou découpe en cours (ou en échec) : progression et annulation. */
function JobRow({ item }: { item: DownloadItem }): React.JSX.Element {
  const { t } = useTranslation('files')
  const cancel = useDownloads((s) => s.cancel)
  const failed = item.status === 'error'
  const label =
    item.actionType === 'trim'
      ? t('job_trim')
      : item.actionType === 'compress'
        ? t('job_compress')
        : t('job_convert')
  const eta = formatEta(item.eta)
  const pct = Math.max(0, Math.min(100, item.progress))
  // Annonce vocale par paliers de 10 % : pas une lecture à chaque pour cent.
  const step = Math.floor(pct / 10) * 10
  return (
    <div className="flex items-center gap-3 px-3 py-2">
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-semibold" title={item.title}>
          {item.title}
        </p>
        {failed ? (
          <p className="mt-0.5 truncate text-xs text-destructive" title={item.errorMessage ?? ''}>
            {t('job_failed')}
            {item.errorMessage ? ` · ${item.errorMessage}` : ''}
          </p>
        ) : (
          <div className="mt-1 flex items-center gap-3">
            <div
              role="progressbar"
              aria-label={label}
              aria-valuemin={0}
              aria-valuemax={100}
              // Sans durée connue, ffmpeg ne donne aucun pourcentage : barre
              // indéterminée (pas de valeur) plutôt qu'un 0 % figé.
              aria-valuenow={pct > 0 ? Math.round(pct) : undefined}
              className="h-1 flex-1 overflow-hidden rounded-full bg-muted"
            >
              <div
                className={cn('h-full rounded-full bg-primary', pct === 0 && 'opacity-40')}
                style={{ width: pct === 0 ? '100%' : `${pct}%` }}
              />
            </div>
            <span className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
              {pct === 0 && <LoaderCircle {...ICON} className="h-4 w-4 animate-spin" />}
              {label}
              {pct > 0 ? ` ${Math.round(pct)} %` : '…'}
              {eta && ` · ${eta}`}
            </span>
            <span className="sr-only" aria-live="polite">
              {step > 0 ? `${label} ${step} %` : ''}
            </span>
          </div>
        )}
      </div>
      <Button
        variant="ghost"
        size="icon"
        title={failed ? t('job_dismiss') : t('job_cancel')}
        aria-label={failed ? t('job_dismiss') : t('job_cancel')}
        onClick={() => cancel(item.id)}
      >
        <X {...ICON} />
      </Button>
    </div>
  )
}

function FileRow({
  item,
  probe,
  onTrim,
  onCompress,
  onDelete,
  onConvert
}: {
  item: DownloadItem
  probe: ProbeState
  onTrim: () => void
  onCompress: () => void
  onDelete: () => void
  onConvert: (target: ConvertTarget) => void
}): React.JSX.Element {
  const { t } = useTranslation('files')
  const remove = useDownloads((s) => s.remove)
  const [menu, setMenu] = useState<'convert' | 'more' | null>(null)
  const [details, setDetails] = useState(false)

  // Le fichier sur disque fait foi : la colonne `ext` peut annoncer un
  // format que le téléchargement n'a jamais produit.
  const ext = realExt(item.filePath, item.ext)
  const kind = kindOf(item, ext, probe)
  const missing = probe === null
  const ready = isEditReady(probe)

  const targets = useMemo<ConvertTarget[]>(() => {
    const all: ConvertTarget[] = kind === 'video' ? ['mp4', 'mp3', 'm4a', 'wav'] : ['mp3', 'm4a', 'wav']
    // Reconvertir vers le même format n'a de sens que pour un .mp4 dont les
    // codecs (AV1, VP9, Opus) sont refusés en montage.
    return all.filter((target) => target !== ext || (target === 'mp4' && ready === false))
  }, [kind, ext, ready])

  const meta = [
    ext.toUpperCase(),
    probe?.height ? `${probe.height}p` : null,
    probe?.durationSec ? formatTime(Math.round(probe.durationSec)) : null,
    (probe?.sizeBytes ?? item.totalBytes) ? formatBytes(probe?.sizeBytes ?? item.totalBytes) : null
  ].filter(Boolean)

  // Un seul mot d'état, et seulement quand quelque chose ne va pas.
  const flag = missing ? (
    <span className="text-destructive" title={t('missing_title')}>
      {t('missing')}
    </span>
  ) : probe && ready === false ? (
    <span className="text-warning" title={t('compat_no_title', { codecs: badCodecs(probe) })}>
      {t('compat_no')}
    </span>
  ) : null

  const closeMenu = (): void => setMenu(null)

  return (
    <div className="group px-3 py-2">
      <div className="flex items-center gap-3">
        <Thumb item={item} kind={kind} dim={missing} />
        <div className="min-w-0 flex-1">
          <p
            className={cn('truncate text-sm font-semibold', missing && 'text-muted-foreground')}
            title={item.title}
          >
            {item.title}
          </p>
          <p className="truncate text-xs text-muted-foreground">
            {meta.join(' · ')}
            {flag && meta.length > 0 && ' · '}
            {flag}
          </p>
        </div>

        {missing ? (
          // Fichier disparu : seule action qui ait encore un sens.
          <Button variant="ghost" size="sm" onClick={() => remove(item.id)}>
            {t('remove_from_list')}
          </Button>
        ) : (
          <div className="flex shrink-0 items-center gap-1">
            <div
              className={cn(
                'flex items-center gap-1 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100',
                menu && 'opacity-100'
              )}
            >
              {targets.length > 0 && (
                <div className="relative">
                  <Button
                    variant="ghost"
                    size="icon"
                    title={t('convert')}
                    aria-label={t('convert')}
                    aria-haspopup="menu"
                    aria-expanded={menu === 'convert'}
                    className={cn(menu === 'convert' && 'bg-muted')}
                    onClick={() => setMenu((v) => (v === 'convert' ? null : 'convert'))}
                  >
                    <ArrowRightLeft {...ICON} />
                  </Button>
                  {menu === 'convert' && (
                    <ConvertMenu
                      targets={targets}
                      onClose={closeMenu}
                      onPick={(target) => {
                        closeMenu()
                        onConvert(target)
                      }}
                    />
                  )}
                </div>
              )}
              <Button
                variant="ghost"
                size="icon"
                title={t('trim')}
                aria-label={t('trim')}
                onClick={onTrim}
              >
                <Scissors {...ICON} />
              </Button>
              {kind === 'video' && (
                <Button
                  variant="ghost"
                  size="icon"
                  title={t('compress')}
                  aria-label={t('compress')}
                  onClick={onCompress}
                >
                  <Shrink {...ICON} />
                </Button>
              )}
              <div className="relative">
                <Button
                  variant="ghost"
                  size="icon"
                  title={t('more')}
                  aria-label={t('more')}
                  aria-haspopup="menu"
                  aria-expanded={menu === 'more'}
                  className={cn(menu === 'more' && 'bg-muted')}
                  onClick={() => setMenu((v) => (v === 'more' ? null : 'more'))}
                >
                  <Ellipsis {...ICON} />
                </Button>
                {menu === 'more' && (
                  <Menu onClose={closeMenu}>
                    <button
                      role="menuitem"
                      className={MENU_ITEM}
                      onClick={() => {
                        closeMenu()
                        if (item.filePath) showFilePath(item.filePath)
                      }}
                    >
                      {t('show_in_folder')}
                    </button>
                    <button
                      role="menuitemcheckbox"
                      aria-checked={details}
                      className={MENU_ITEM}
                      onClick={() => {
                        closeMenu()
                        setDetails((v) => !v)
                      }}
                    >
                      {details ? t('info_hide') : t('info')}
                    </button>
                    <button
                      role="menuitem"
                      className={cn(MENU_ITEM, 'text-destructive')}
                      onClick={() => {
                        closeMenu()
                        onDelete()
                      }}
                    >
                      {t('delete')}
                    </button>
                  </Menu>
                )}
              </div>
            </div>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => item.filePath && openFilePath(item.filePath)}
            >
              {t('play')}
            </Button>
          </div>
        )}
      </div>
      {details && !missing && (
        <div className="mt-2 flex gap-3 pb-1">
          {/* Cale de la largeur de la miniature : les détails s'alignent sur le titre. */}
          <div className="w-16 shrink-0" />
          <div className="min-w-0 flex-1">
            <InfoPanel item={item} probe={probe} kind={kind} onConvert={onConvert} />
          </div>
        </div>
      )}
    </div>
  )
}

export function MyFiles(): React.JSX.Element {
  const { t } = useTranslation('files')
  const items = useDownloads((s) => s.items)
  const remove = useDownloads((s) => s.remove)
  const [query, setQuery] = useState('')
  const [kindFilter, setKindFilter] = useState<KindFilter>('all')
  const [sort, setSort] = useState<SortKey>('date')
  const [trimItem, setTrimItem] = useState<DownloadItem | null>(null)
  const [compressItem, setCompressItem] = useState<DownloadItem | null>(null)
  const [deleteItem, setDeleteItem] = useState<DownloadItem | null>(null)

  const library = useMemo(() => items.filter((i) => i.status === 'completed' && i.filePath), [items])
  // Conversions et découpes lancées d'ici : visibles tant qu'elles tournent,
  // et en cas d'échec (sinon l'erreur n'apparaissait que dans un autre écran).
  const jobs = useMemo(
    () =>
      items.filter(
        (i) =>
          (i.actionType === 'convert' || i.actionType === 'trim' || i.actionType === 'compress') &&
          (i.status === 'processing' || i.status === 'error')
      ),
    [items]
  )
  const probes = useProbes(library.map((i) => i.id))

  const needle = query.trim().toLowerCase()
  const files = library
    .filter((i) => !needle || i.title.toLowerCase().includes(needle))
    .filter(
      (i) =>
        kindFilter === 'all' ||
        kindOf(i, realExt(i.filePath, i.ext), probes.get(i.id)) === kindFilter
    )
    .sort((a, b) => {
      if (sort === 'name') return a.title.localeCompare(b.title, undefined, { numeric: true })
      if (sort === 'size') {
        const size = (i: DownloadItem): number => probes.get(i.id)?.sizeBytes ?? i.totalBytes ?? -1
        return size(b) - size(a)
      }
      return (b.completedAt ?? b.createdAt) - (a.completedAt ?? a.createdAt)
    })

  const convert = (item: DownloadItem, target: ConvertTarget): void => {
    window.downloady.media.convert(item.id, target).catch((e) => reportIpcError(t('err_convert'), e))
  }

  const trash = (item: DownloadItem): void => {
    setDeleteItem(null)
    window.downloady.media.delete(item.id).then(
      () => {
        // Le main retire la ligne de la base sans événement : on aligne le store.
        useDownloads.setState((s) => ({ items: s.items.filter((i) => i.id !== item.id) }))
        useUI.getState().notify(t('toast_deleted'), 'success')
      },
      (e) => reportIpcError(t('err_delete'), e)
    )
  }

  const pickFile = (): void => {
    window.downloady.media.addFile().then(
      (item) => {
        if (item) setCompressItem(item)
      },
      (e) => reportIpcError(t('err_add_file'), e)
    )
  }

  const openFolder = (): void => {
    window.downloady.system.openDownloadDir().then(
      (erreur) => {
        if (erreur) reportIpcError(t('err_open_folder'), erreur)
      },
      (e) => reportIpcError(t('err_open_folder'), e)
    )
  }

  const filters: Array<[KindFilter, string]> = [
    ['all', t('filter_all')],
    ['video', t('filter_video')],
    ['audio', t('filter_audio')]
  ]

  return (
    <div className="w-full max-w-[52rem] pb-8">
      <div className="mb-5 flex items-center justify-between gap-4">
        <h1 className="text-xl">{t('title')}</h1>
        <div className="flex items-center gap-2">
          <Button variant="outline" onClick={pickFile}>
            <Shrink {...ICON} /> {t('compress_file')}
          </Button>
          <Button variant="outline" title={t('open_folder_title')} onClick={openFolder}>
            <FolderOpen {...ICON} /> {t('open_folder')}
          </Button>
        </div>
      </div>

      {library.length > 0 && (
        <div className="mb-4 flex flex-wrap items-center gap-3">
          <div className="no-drag relative w-60">
            <Search
              {...ICON}
              className="pointer-events-none absolute left-2.5 top-2 h-4 w-4 text-muted-foreground"
            />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t('search')}
              aria-label={t('search')}
              className={cn(FIELD, 'w-full pl-8 pr-8')}
            />
            {query && (
              <button
                onClick={() => setQuery('')}
                title={t('search_clear')}
                aria-label={t('search_clear')}
                className="absolute right-1 top-1 flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground transition-colors duration-100 hover:bg-muted hover:text-foreground"
              >
                <X {...ICON} />
              </button>
            )}
          </div>

          <div
            role="group"
            aria-label={t('filter_label')}
            className="no-drag inline-flex rounded-md border border-input p-0.5"
          >
            {filters.map(([key, label]) => (
              <button
                key={key}
                aria-pressed={kindFilter === key}
                onClick={() => setKindFilter(key)}
                className={cn(
                  'h-7 rounded-[3px] px-2.5 text-sm transition-colors duration-100',
                  kindFilter === key
                    ? 'bg-accent font-semibold text-accent-foreground'
                    : 'text-muted-foreground hover:text-foreground'
                )}
              >
                {label}
              </button>
            ))}
          </div>

          <select
            value={sort}
            onChange={(e) => setSort(e.target.value as SortKey)}
            title={t('sort_label')}
            aria-label={t('sort_label')}
            className={cn(FIELD, 'no-drag')}
          >
            <option value="date">{t('sort_date')}</option>
            <option value="name">{t('sort_name')}</option>
            <option value="size">{t('sort_size')}</option>
          </select>

          <span className="ml-auto text-xs text-muted-foreground">
            {t('count', { count: library.length })}
          </span>
        </div>
      )}

      {jobs.length > 0 && (
        <section className="mb-6">
          <h2 className="mb-2 text-sm font-semibold">{t('jobs_title')}</h2>
          <div className="divide-y divide-border rounded-lg border border-border bg-card">
            {jobs.map((item) => (
              <JobRow key={item.id} item={item} />
            ))}
          </div>
        </section>
      )}

      {library.length === 0 ? (
        jobs.length === 0 && <p className="text-sm text-muted-foreground">{t('empty_hint')}</p>
      ) : files.length === 0 ? (
        <div className="flex flex-col items-start gap-3">
          <p className="text-sm text-muted-foreground">{t('no_result')}</p>
          <Button
            variant="outline"
            onClick={() => {
              setQuery('')
              setKindFilter('all')
            }}
          >
            {t('reset_filters')}
          </Button>
        </div>
      ) : (
        // Pas d'overflow-hidden : les menus des lignes doivent pouvoir déborder du cadre.
        <div className="divide-y divide-border rounded-lg border border-border bg-card">
          {files.map((item) => (
            <FileRow
              key={item.id}
              item={item}
              probe={probes.has(item.id) ? probes.get(item.id) : undefined}
              onTrim={() => setTrimItem(item)}
              onCompress={() => setCompressItem(item)}
              onDelete={() => setDeleteItem(item)}
              onConvert={(target) => convert(item, target)}
            />
          ))}
        </div>
      )}

      {trimItem && (
        <TrimModal
          item={trimItem}
          duration={probes.get(trimItem.id)?.durationSec ?? null}
          onClose={() => setTrimItem(null)}
        />
      )}
      {compressItem && (
        <CompressModal
          item={compressItem}
          probe={probes.has(compressItem.id) ? probes.get(compressItem.id) : undefined}
          onClose={() => setCompressItem(null)}
        />
      )}
      {deleteItem && (
        <DeleteModal
          item={deleteItem}
          onClose={() => setDeleteItem(null)}
          onTrash={() => trash(deleteItem)}
          onRemove={() => {
            remove(deleteItem.id)
            setDeleteItem(null)
          }}
        />
      )}
    </div>
  )
}
