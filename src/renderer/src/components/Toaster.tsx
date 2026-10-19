import { useEffect, useState } from 'react'
import { CircleAlert, CircleCheck, Info, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { cn } from '@lib/utils'
import { useUI, type ToastKind } from '../stores/useUI'

/** Une erreur reste plus longtemps : elle demande d'être lue, pas juste aperçue. */
const DUREE_MS: Record<ToastKind, number> = { success: 4000, info: 5000, error: 9000 }

const STYLE: Record<ToastKind, { icon: typeof Info; color: string; bar: string }> = {
  success: { icon: CircleCheck, color: 'text-success', bar: 'bg-success' },
  info: { icon: Info, color: 'text-info', bar: 'bg-info' },
  error: { icon: CircleAlert, color: 'text-destructive', bar: 'bg-destructive' }
}

interface ToastCardProps {
  kind: ToastKind
  message: string
  /** Absent : le toast reste jusqu'à sa fermeture manuelle (bandeau `notice`). */
  duration?: number
  onClose: () => void
}

function ToastCard({ kind, message, duration, onClose }: ToastCardProps): React.JSX.Element {
  const { t } = useTranslation('common')
  // Survol ou focus clavier : le compte à rebours s'arrête, on a le temps de lire.
  const [paused, setPaused] = useState(false)
  const { icon: Icon, color, bar } = STYLE[kind]

  useEffect(() => {
    if (!duration || paused) return
    const timer = window.setTimeout(onClose, duration)
    return () => window.clearTimeout(timer)
    // onClose est recréé à chaque rendu du parent : l'inclure relancerait le délai.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [duration, paused])

  return (
    <div
      // Une erreur interrompt le lecteur d'écran, le reste attend son tour.
      role={kind === 'error' ? 'alert' : 'status'}
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={() => setPaused(false)}
      className="animate-toast-in pointer-events-auto relative flex items-start gap-3 overflow-hidden rounded-xl border border-border bg-popover py-2.5 pl-4 pr-2 text-sm text-popover-foreground shadow-lg"
    >
      <span className={cn('absolute inset-y-0 left-0 w-1', bar)} aria-hidden="true" />
      <Icon className={cn('mt-0.5 h-4 w-4 shrink-0', color)} aria-hidden="true" />
      <span className="selectable min-w-0 flex-1 break-words leading-snug">{message}</span>
      <button
        type="button"
        onClick={onClose}
        title={t('close')}
        aria-label={t('close')}
        className="-mt-1 flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  )
}

/**
 * Pile de notifications en bas à droite : toasts (`notify`) et bandeau d'erreur
 * (`notice`, alimenté par `reportIpcError`) passent par le même rendu.
 */
export function Toaster(): React.JSX.Element {
  const { t } = useTranslation('common')
  const toasts = useUI((s) => s.toasts)
  const dismissToast = useUI((s) => s.dismissToast)
  const notice = useUI((s) => s.notice)
  const setNotice = useUI((s) => s.setNotice)

  return (
    <div
      role="region"
      aria-label={t('notifications')}
      aria-live="polite"
      className="no-drag pointer-events-none fixed bottom-6 right-8 z-50 flex w-88 max-w-[calc(100vw-4rem)] flex-col gap-2"
    >
      {toasts.map((toast) => (
        <ToastCard
          key={toast.id}
          kind={toast.kind}
          message={toast.message}
          duration={DUREE_MS[toast.kind]}
          onClose={() => dismissToast(toast.id)}
        />
      ))}
      {/* Clé = message : une nouvelle erreur rejoue l'animation d'entrée. */}
      {notice && (
        <ToastCard key={notice} kind="error" message={notice} onClose={() => setNotice(null)} />
      )}
    </div>
  )
}
