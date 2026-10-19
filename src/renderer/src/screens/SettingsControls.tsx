import { useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { cn } from '@lib/utils'

/**
 * Briques de l'écran des réglages : ligne libellée, interrupteur, sélecteur
 * segmenté, curseur borné, champs texte et nombre tamponnés.
 *
 * Aucune ne contient de texte : tout libellé vient de l'écran (i18n).
 */

/** Message d'erreur sous un champ (le jeton `destructive` est lisible dans les deux thèmes). */
export const errorText = 'text-xs text-destructive'

export interface RowIds {
  /** À poser sur le contrôle : le <label> de la ligne pointe dessus. */
  id: string
  labelId: string
  describedBy: string | undefined
}

/** Cadre unique d'un onglet : ses lignes sont séparées par un filet. */
export function Group({ children }: { children: React.ReactNode }): React.JSX.Element {
  return (
    <div className="divide-y divide-border rounded-lg border border-border bg-card">{children}</div>
  )
}

/**
 * Une ligne de réglage : libellé + aide courte à gauche, contrôle à droite.
 *
 * `group` : le contrôle est un groupe (boutons radio, plusieurs boutons) et non
 * un champ unique — un <label for> ne pointerait sur rien, on expose donc le
 * libellé par `aria-labelledby`.
 */
export function Row({
  label,
  hint,
  group = false,
  children
}: {
  label: string
  hint?: string
  group?: boolean
  children: (ids: RowIds) => React.ReactNode
}): React.JSX.Element {
  const id = useId()
  const labelId = `${id}-label`
  const hintId = `${id}-hint`
  return (
    <div className="group flex items-center justify-between gap-6 px-4 py-3">
      <div className="min-w-0">
        {group ? (
          <div id={labelId} className="text-sm">
            {label}
          </div>
        ) : (
          <label id={labelId} htmlFor={id} className="text-sm">
            {label}
          </label>
        )}
        {hint && (
          <p id={hintId} className="break-words text-xs text-muted-foreground">
            {hint}
          </p>
        )}
      </div>
      <div className="shrink-0">
        {children({ id, labelId, describedBy: hint ? hintId : undefined })}
      </div>
    </div>
  )
}

export function Switch({
  ids,
  checked,
  disabled,
  onChange
}: {
  ids: RowIds
  checked: boolean
  disabled?: boolean
  onChange: (v: boolean) => void
}): React.JSX.Element {
  return (
    <button
      type="button"
      id={ids.id}
      role="switch"
      aria-checked={checked}
      aria-labelledby={ids.labelId}
      aria-describedby={ids.describedBy}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      // 36×20 px. Le pouce change de côté par alignement, sans translation animée.
      className={cn(
        'no-drag inline-flex h-5 w-9 shrink-0 items-center rounded-full border px-0.5 transition-colors duration-100 disabled:opacity-50',
        checked ? 'justify-end border-primary bg-primary' : 'justify-start border-input bg-transparent'
      )}
    >
      <span
        className={cn(
          'h-3.5 w-3.5 rounded-full',
          checked ? 'bg-primary-foreground' : 'bg-muted-foreground'
        )}
      />
    </button>
  )
}

export interface Option<T extends string> {
  value: T
  label: string
}

/**
 * Sélecteur segmenté (2 à 4 choix visibles d'un coup, sans menu à dérouler).
 * Clavier : un seul arrêt de tabulation, flèches pour changer — le comportement
 * attendu d'un groupe de boutons radio.
 */
export function Segmented<T extends string>({
  ids,
  value,
  options,
  disabled,
  onChange
}: {
  ids: RowIds
  value: T
  options: Option<T>[]
  disabled?: boolean
  onChange: (v: T) => void
}): React.JSX.Element {
  const refs = useRef<(HTMLButtonElement | null)[]>([])
  const onKeyDown = (e: React.KeyboardEvent, i: number): void => {
    const pas =
      e.key === 'ArrowRight' || e.key === 'ArrowDown'
        ? 1
        : e.key === 'ArrowLeft' || e.key === 'ArrowUp'
          ? -1
          : 0
    if (!pas) return
    e.preventDefault()
    const j = (i + pas + options.length) % options.length
    refs.current[j]?.focus()
    onChange(options[j].value)
  }
  // Valeur hors liste (ne devrait pas arriver) : le premier bouton reste atteignable au clavier.
  const aucune = !options.some((o) => o.value === value)
  return (
    <div
      role="radiogroup"
      aria-labelledby={ids.labelId}
      aria-describedby={ids.describedBy}
      className={cn(
        'no-drag inline-flex rounded-md border border-input p-0.5',
        disabled && 'opacity-50'
      )}
    >
      {options.map((o, i) => {
        const actif = o.value === value
        return (
          <button
            key={o.value}
            ref={(el) => {
              refs.current[i] = el
            }}
            type="button"
            role="radio"
            aria-checked={actif}
            tabIndex={actif || (aucune && i === 0) ? 0 : -1}
            disabled={disabled}
            onClick={() => !actif && onChange(o.value)}
            onKeyDown={(e) => onKeyDown(e, i)}
            className={cn(
              'inline-flex h-7 items-center rounded-[3px] px-2.5 text-sm transition-colors duration-100',
              actif
                ? 'bg-accent font-semibold text-foreground'
                : 'text-muted-foreground hover:text-foreground disabled:hover:text-muted-foreground'
            )}
          >
            {o.label}
          </button>
        )
      })}
    </div>
  )
}

/**
 * Curseur borné avec valeur affichée.
 *
 * POURQUOI un tampon local : chaque enregistrement est une écriture disque
 * synchrone côté main. Glisser de 1 à 16 en produirait quinze ; on n'enregistre
 * qu'au relâchement (souris, clavier ou perte de focus).
 */
export function Slider({
  ids,
  value,
  min,
  max,
  disabled,
  onCommit
}: {
  ids: RowIds
  value: number
  min: number
  max: number
  disabled?: boolean
  onCommit: (v: number) => void
}): React.JSX.Element {
  const [local, setLocal] = useState(value)
  useEffect(() => setLocal(value), [value])
  const commit = (): void => {
    if (local !== value) onCommit(local)
  }
  return (
    <div className={cn('flex items-center gap-3', disabled && 'opacity-50')}>
      <input
        id={ids.id}
        type="range"
        min={min}
        max={max}
        step={1}
        value={local}
        disabled={disabled}
        aria-describedby={ids.describedBy}
        onChange={(e) => setLocal(Number(e.target.value))}
        onPointerUp={commit}
        onKeyUp={commit}
        onBlur={commit}
        className="no-drag h-1 w-40 cursor-pointer rounded-full"
        style={{ accentColor: 'var(--primary)' }}
      />
      <output htmlFor={ids.id} className="w-6 text-right text-sm tabular-nums">
        {local}
      </output>
    </div>
  )
}

export const inputClass =
  'no-drag h-8 rounded-md border border-input bg-card px-2.5 text-sm disabled:opacity-50'

/**
 * Champ texte tamponné localement, validé à la saisie, enregistré à la sortie.
 *
 * POURQUOI : les réglages sont contrôlés dans le process main (V2). Un champ
 * piloté directement par `data` renvoyait CHAQUE frappe : « socks5:/ » ou un
 * modèle de nom amputé de « %(ext)s » étaient refusés en cours de saisie, et la
 * valeur repartait en arrière — impossible de taper quoi que ce soit. On saisit
 * librement, l'erreur s'affiche sous le champ, et rien n'est envoyé tant que la
 * valeur est invalide. Échap annule la saisie.
 */
export function TextField({
  ids,
  value,
  placeholder,
  validate,
  onCommit
}: {
  ids: RowIds
  value: string
  placeholder?: string
  /** Message court si la valeur est invalide, sinon null. */
  validate: (v: string) => string | null
  /** Rend la valeur finalement retenue par le main. */
  onCommit: (v: string) => Promise<string>
}): React.JSX.Element {
  const [local, setLocal] = useState(value)
  useEffect(() => setLocal(value), [value])
  const errId = `${ids.id}-err`
  const saisie = local.trim()
  const error = saisie === value ? null : validate(saisie)
  return (
    <div className="flex w-72 flex-col items-end gap-1">
      <input
        id={ids.id}
        type="text"
        spellCheck={false}
        autoComplete="off"
        className={cn(inputClass, 'w-full font-mono', error && 'border-destructive')}
        placeholder={placeholder}
        value={local}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? errId : ids.describedBy}
        onChange={(e) => setLocal(e.target.value)}
        onBlur={() => {
          if (error) return // on laisse la saisie en place pour qu'elle soit corrigée
          if (saisie === value) setLocal(value)
          else onCommit(saisie).then(setLocal, () => setLocal(value))
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur()
          else if (e.key === 'Escape') setLocal(value)
        }}
      />
      {error && (
        <p id={errId} role="alert" className={errorText}>
          {error}
        </p>
      )}
    </div>
  )
}

/** Champ entier borné, enregistré à la sortie (une saisie illisible est simplement annulée). */
export function NumberField({
  ids,
  value,
  min,
  max,
  disabled,
  suffix,
  onCommit
}: {
  ids: RowIds
  value: number
  min: number
  max: number
  disabled?: boolean
  suffix?: string
  onCommit: (v: number) => void
}): React.JSX.Element {
  const [local, setLocal] = useState(String(value))
  useEffect(() => setLocal(String(value)), [value])
  const commit = (): void => {
    const n = Math.round(Number(local))
    if (local.trim() === '' || !Number.isFinite(n)) return setLocal(String(value))
    const borne = Math.max(min, Math.min(max, n))
    setLocal(String(borne))
    if (borne !== value) onCommit(borne)
  }
  return (
    <div className={cn('flex items-center gap-2', disabled && 'opacity-50')}>
      <input
        id={ids.id}
        type="number"
        min={min}
        max={max}
        step={1}
        disabled={disabled}
        aria-describedby={ids.describedBy}
        className={cn(inputClass, 'w-20 text-right tabular-nums')}
        value={local}
        onChange={(e) => setLocal(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur()
          else if (e.key === 'Escape') setLocal(String(value))
        }}
      />
      {suffix && <span className="text-sm text-muted-foreground">{suffix}</span>}
    </div>
  )
}

/**
 * Barre de progression fine ; `value` null = durée inconnue (remplissage pâle,
 * l'état est dit en toutes lettres par l'appelant).
 *
 * Le texte pour lecteur d'écran n'avance que par paliers de 10 % : annoncer
 * chaque pour cent noierait l'utilisateur.
 */
export function ProgressBar({
  value,
  label
}: {
  value: number | null
  label: string
}): React.JSX.Element {
  const { i18n } = useTranslation()
  const borne = value === null ? null : Math.max(0, Math.min(100, value))
  const palier = borne === null ? null : Math.floor(borne / 10) * 10
  return (
    <>
      <div
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={borne === null ? undefined : Math.round(borne)}
        className="h-1 w-full overflow-hidden rounded-full bg-muted"
      >
        <div
          className={cn('h-full rounded-full', borne === null ? 'bg-primary/40' : 'bg-primary')}
          style={{ width: borne === null ? '100%' : `${borne}%` }}
        />
      </div>
      <span className="sr-only" aria-live="polite">
        {palier === null
          ? label
          : `${label} ${new Intl.NumberFormat(i18n.language, { style: 'percent' }).format(palier / 100)}`}
      </span>
    </>
  )
}
