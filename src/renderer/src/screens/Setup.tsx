import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@components/ui/button'
import { cn, formatBytes, ipcErrorMessage } from '@lib/utils'
import { applyLanguage } from '../lib/i18n'
import type { BinaryStatus } from '../../../shared/ipc'
import { ProgressBar } from './SettingsControls'

interface BinProgress {
  binary: string
  phase: 'download' | 'extract' | 'done'
  received?: number
  total?: number | null
}

/** Les deux installations suivies ; ffprobe arrive dans l'archive ffmpeg. */
type StepKey = 'yt-dlp' | 'ffmpeg'
const STEPS: StepKey[] = ['yt-dlp', 'ffmpeg']

interface Step {
  state: 'waiting' | 'download' | 'extract' | 'done' | 'error'
  received?: number
  total?: number | null
}

type Steps = Record<StepKey, Step>

const VIDE: Steps = { 'yt-dlp': { state: 'waiting' }, ffmpeg: { state: 'waiting' } }

/** Sans événement de progression pendant ce délai, on rassure au lieu de laisser croire à un blocage. */
const DELAI_LENTEUR_MS = 20_000

/** Ce qui est déjà sur le disque (une relance ne retélécharge que le manquant). */
function depuisStatut(status: BinaryStatus[]): Steps {
  const a = (name: BinaryStatus['name']): boolean =>
    status.some((s) => s.name === name && s.installed)
  return {
    'yt-dlp': { state: a('yt-dlp') ? 'done' : 'waiting' },
    // ffprobe compte : sans lui le main réinstalle toute l'archive ffmpeg.
    ffmpeg: { state: a('ffmpeg') && a('ffprobe') ? 'done' : 'waiting' }
  }
}

/** Écran de premier lancement : télécharge yt-dlp + ffmpeg. */
export function Setup({ onReady }: { onReady: () => void }): React.JSX.Element {
  const { t } = useTranslation('setup')
  const [installing, setInstalling] = useState(false)
  const [steps, setSteps] = useState<Steps>(VIDE)
  const [error, setError] = useState<string | null>(null)
  const [slow, setSlow] = useState(false)
  const lastEvent = useRef(0)

  useEffect(() => {
    let vivant = true
    // App.tsx n'applique la langue qu'une fois les binaires prêts : sans ceci,
    // un utilisateur anglophone réinstallant les composants verrait du français.
    window.downloady.settings.get().then(
      (s) => vivant && s.language && applyLanguage(s.language),
      () => undefined
    )
    window.downloady.binaries.status().then(
      (s) => vivant && setSteps((cur) => (Object.values(cur).some((x) => x.state !== 'waiting') ? cur : depuisStatut(s))),
      () => undefined
    )
    const unsub = window.downloady.events.onBinProgress((raw) => {
      const p = raw as BinProgress
      lastEvent.current = Date.now()
      setSlow(false)
      // Deno (facultatif) passe par le même canal : il n'a pas de ligne ici.
      if (p.binary !== 'yt-dlp' && p.binary !== 'ffmpeg') return
      const cle: StepKey = p.binary
      setSteps((cur) => ({
        ...cur,
        [cle]: { state: p.phase, received: p.received, total: p.total }
      }))
    })
    return () => {
      vivant = false
      unsub()
    }
  }, [])

  // Un téléchargement muet n'est pas forcément mort (débit faible, GitHub lent) :
  // on le dit, plutôt que de laisser une barre immobile sans explication.
  useEffect(() => {
    if (!installing) return
    const timer = setInterval(() => {
      setSlow(Date.now() - lastEvent.current > DELAI_LENTEUR_MS)
    }, 2000)
    return () => clearInterval(timer)
  }, [installing])

  const install = async (): Promise<void> => {
    setInstalling(true)
    setError(null)
    setSlow(false)
    lastEvent.current = Date.now()
    // Les étapes en échec repartent de zéro, celles déjà faites restent cochées.
    setSteps((cur) => {
      const next = { ...cur }
      for (const k of STEPS) if (next[k].state !== 'done') next[k] = { state: 'waiting' }
      return next
    })
    try {
      const status = await window.downloady.binaries.ensure()
      setSteps(depuisStatut(status))
      // Deno est optionnel : yt-dlp, ffmpeg ET ffprobe sont indispensables.
      const ok = status
        .filter((s) => s.name === 'yt-dlp' || s.name === 'ffmpeg' || s.name === 'ffprobe')
        .every((s) => s.installed)
      if (ok) onReady()
      else {
        marquerEchec()
        setError(t('errorIncomplete'))
      }
    } catch (e) {
      marquerEchec()
      setError(ipcErrorMessage(e))
    } finally {
      setInstalling(false)
      setSlow(false)
    }
  }

  /**
   * L'installation est séquentielle et s'arrête à la première erreur : la
   * première étape non terminée est donc celle qui a échoué.
   */
  const marquerEchec = (): void => {
    setSteps((cur) => {
      const fautive = STEPS.find((k) => cur[k].state !== 'done')
      return fautive ? { ...cur, [fautive]: { state: 'error' } } : cur
    })
  }

  const started = installing || error !== null

  return (
    <div className="w-full max-w-[52rem]">
      <h1 className="mb-1 text-xl">{t('title')}</h1>
      <p className="mb-5 text-sm text-muted-foreground">{t('intro')}</p>

      <ul className="divide-y divide-border rounded-lg border border-border bg-card">
        {STEPS.map((k) => (
          <StepRow
            key={k}
            name={k === 'ffmpeg' ? t('ffmpegName') : k}
            step={steps[k]}
            started={started}
            t={t}
          />
        ))}
      </ul>

      <div aria-live="polite" className="mt-4 flex flex-col items-start gap-3">
        {!installing && !error && <Button onClick={install}>{t('install')}</Button>}
        {/* L'extraction n'émet aucun événement : son silence n'est pas une lenteur réseau. */}
        {installing && slow && steps.ffmpeg.state !== 'extract' && (
          <p className="text-xs text-muted-foreground">{t('slow')}</p>
        )}
        {error && (
          <div role="alert" className="flex flex-col items-start gap-3">
            {/* Une phrase sans jargon ; le détail technique reste en infobulle et au journal. */}
            <p className="text-sm text-destructive" title={error}>
              {t('error')}
            </p>
            <div className="flex gap-2">
              <Button onClick={install} autoFocus>
                {t('retry')}
              </Button>
              <Button
                variant="outline"
                onClick={() => void window.downloady.system.openLogs().catch(() => undefined)}
              >
                {t('logs')}
              </Button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

function StepRow({
  name,
  step,
  started,
  t
}: {
  name: string
  step: Step
  started: boolean
  t: (key: string) => string
}): React.JSX.Element {
  const actif = step.state === 'download' || step.state === 'extract'
  // Taille totale inconnue ou extraction : barre « durée inconnue », jamais figée à 0 %.
  const pct =
    step.state === 'download' && step.received && step.total
      ? (step.received / step.total) * 100
      : null
  const etat =
    step.state === 'done'
      ? t('done')
      : step.state === 'error'
        ? t('failed')
        : step.state === 'extract'
          ? t('extracting')
          : step.state === 'download'
            ? step.received
              ? `${formatBytes(step.received)}${step.total ? ` / ${formatBytes(step.total)}` : ''}`
              : t('downloading')
            : started
              ? t('waiting')
              : ''
  return (
    <li className="px-4 py-3">
      <div className="flex items-baseline justify-between gap-4">
        <span className="text-sm">{name}</span>
        {/* Un mot, coloré seulement pour le succès et l'erreur. */}
        <span
          className={cn(
            'text-xs tabular-nums',
            step.state === 'done'
              ? 'text-success'
              : step.state === 'error'
                ? 'text-destructive'
                : 'text-muted-foreground'
          )}
        >
          {etat}
        </span>
      </div>
      <div className="mt-2">
        {actif ? (
          <ProgressBar value={pct} label={name} />
        ) : (
          <div aria-hidden="true" className="h-1 overflow-hidden rounded-full bg-muted">
            {step.state === 'done' && <div className="h-full w-full rounded-full bg-success" />}
          </div>
        )}
      </div>
    </li>
  )
}
