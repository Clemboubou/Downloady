import { useEffect, useRef, useState } from 'react'
import { FolderOpen, Loader2, RotateCcw } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import { Button } from '@components/ui/button'
import { cn, ipcErrorMessage } from '@lib/utils'
import { useSettings } from '../stores/useSettings'
import { useUI } from '../stores/useUI'
import { LANGUAGES } from '../lib/i18n'
import {
  DEFAULT_SETTINGS,
  type BinaryStatus,
  type SettingsData,
  type UpdateState
} from '../../../shared/ipc'
import {
  Group,
  NumberField,
  ProgressBar,
  Row,
  Segmented,
  Slider,
  Switch,
  TextField,
  errorText,
  inputClass,
  type RowIds
} from './SettingsControls'

type TabKey = 'general' | 'download' | 'format' | 'network' | 'advanced' | 'about'

const TABS: { key: TabKey; i18nKey: string }[] = [
  { key: 'general', i18nKey: 'tabGeneral' },
  { key: 'download', i18nKey: 'tabDownload' },
  { key: 'format', i18nKey: 'tabFormat' },
  { key: 'network', i18nKey: 'tabNetwork' },
  { key: 'advanced', i18nKey: 'tabAdvanced' },
  { key: 'about', i18nKey: 'tabAbout' }
]

/** Action secondaire d'une ligne : visible au survol ou au focus de la ligne seulement. */
const auSurvol =
  'opacity-0 focus-visible:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100'

/** Onglet rouvert au retour sur l'écran (l'écran est démonté quand on change de page). */
let dernierOnglet: TabKey = 'general'

/**
 * Mêmes règles que Settings.sanitize côté main, qui reste seul juge (V2) : ces
 * copies ne servent qu'à prévenir pendant la saisie au lieu de laisser le main
 * refuser en silence.
 */
const PROXY_RE = /^(https?|socks4a?|socks5h?):\/\/[^\s]+$/i
const SPEED_LIMIT_MAX_KBPS = 1_000_000
/** Navigateurs acceptés par le main pour --cookies-from-browser (noms propres, non traduits). */
const BROWSERS: [string, string][] = [
  ['firefox', 'Firefox'],
  ['chrome', 'Chrome'],
  ['edge', 'Edge'],
  ['brave', 'Brave'],
  ['chromium', 'Chromium'],
  ['opera', 'Opera'],
  ['vivaldi', 'Vivaldi']
]

const notifyError = (message: string): void => useUI.getState().notify(message, 'error')

/**
 * Limite de débit saisie en Ko/s ou Mo/s (stockée en Kio/s, l'unité de
 * --limit-rate). Changer d'unité réinterprète le nombre tapé : « 5 » puis
 * « Mo/s » donne 5 Mo/s, pas 0,005.
 */
function SpeedLimit({
  ids,
  value,
  t,
  onCommit
}: {
  ids: RowIds
  value: number
  t: TFunction<'settings'>
  onCommit: (kbps: number) => void
}): React.JSX.Element {
  type Unit = 'kb' | 'mb'
  const [unit, setUnit] = useState<Unit>(value >= 1024 ? 'mb' : 'kb')
  const affiche = (kbps: number, u: Unit): string =>
    kbps === 0 ? '' : u === 'mb' ? String(Number((kbps / 1024).toFixed(2))) : String(kbps)
  const [local, setLocal] = useState(affiche(value, unit))
  // `unit` volontairement hors dépendances : au changement d'unité on garde le
  // nombre tapé, c'est l'enregistrement qui suit qui rafraîchit l'affichage.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => setLocal(affiche(value, unit)), [value])

  /** null = saisie illisible ; vide = 0 = illimité. La virgule décimale française est acceptée. */
  const parse = (texte: string, u: Unit): number | null => {
    const s = texte.trim().replace(',', '.')
    if (s === '') return 0
    const n = Number(s)
    if (!Number.isFinite(n) || n < 0) return null
    return Math.round(u === 'mb' ? n * 1024 : n)
  }
  const erreurPour = (kbps: number | null): string | null =>
    kbps === null
      ? t('speedInvalid')
      : kbps > SPEED_LIMIT_MAX_KBPS
        ? t('speedTooHigh', { max: Math.floor(SPEED_LIMIT_MAX_KBPS / 1024) })
        : null

  const kbps = parse(local, unit)
  const error = erreurPour(kbps)
  const errId = `${ids.id}-err`
  const commit = (k: number | null, u: Unit): void => {
    if (k === null || erreurPour(k)) return
    if (k !== value) onCommit(k)
    else setLocal(affiche(value, u))
  }

  return (
    <div className="flex flex-col items-end gap-1">
      <div className="flex items-center gap-2">
        <input
          id={ids.id}
          type="text"
          inputMode="decimal"
          autoComplete="off"
          className={cn(inputClass, 'w-24 text-right tabular-nums', error && 'border-destructive')}
          placeholder={t('speedUnlimited')}
          value={local}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errId : ids.describedBy}
          onChange={(e) => setLocal(e.target.value)}
          // Sans modification, on n'enregistre rien : 1500 Ko/s s'affiche « 1.46 »
          // en Mo/s, et le réenregistrer tel quel l'arrondirait à 1495.
          onBlur={() => local !== affiche(value, unit) && commit(kbps, unit)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.currentTarget.blur()
            else if (e.key === 'Escape') setLocal(affiche(value, unit))
          }}
        />
        <select
          aria-label={t('speedUnit')}
          className={inputClass}
          value={unit}
          onChange={(e) => {
            const u = e.target.value as Unit
            setUnit(u)
            commit(parse(local, u), u)
          }}
        >
          <option value="kb">{t('unitKb')}</option>
          <option value="mb">{t('unitMb')}</option>
        </select>
      </div>
      {error && (
        <p id={errId} role="alert" className={errorText}>
          {error}
        </p>
      )}
    </div>
  )
}

/**
 * Une ligne terme / valeur de « À propos » : état éventuel à la suite de la
 * valeur (annoncé aux lecteurs d'écran), action à droite, complément dessous.
 */
function Fact({
  term,
  value,
  status,
  action,
  children
}: {
  term: string
  value: string
  status?: string | null
  action?: React.ReactNode
  children?: React.ReactNode
}): React.JSX.Element {
  return (
    <div className="flex items-start gap-4 px-4 py-3">
      <dt className="w-24 shrink-0 text-sm">{term}</dt>
      <dd className="min-w-0 flex-1">
        <div className="flex min-h-5 items-center justify-between gap-4">
          <span className="min-w-0 break-all text-sm text-muted-foreground">
            {value}
            <span aria-live="polite">{status ? ` · ${status}` : ''}</span>
          </span>
          {action && <span className="-my-1 shrink-0">{action}</span>}
        </div>
        {children}
      </dd>
    </div>
  )
}

/**
 * Bloc « À propos » : versions, mises à jour, journaux.
 * Reste monté même quand un autre onglet est affiché, pour qu'une mise à jour
 * de yt-dlp en cours ne perde pas son état si l'on change d'onglet.
 */
function About({ t }: { t: TFunction<'settings'> }): React.JSX.Element {
  const [version, setVersion] = useState('')
  const [bins, setBins] = useState<BinaryStatus[]>([])
  const [upd, setUpd] = useState<UpdateState | null>(null)
  const [ytBusy, setYtBusy] = useState(false)
  const [ytPct, setYtPct] = useState<number | null>(null)
  const [ytDone, setYtDone] = useState<string | null>(null)

  useEffect(() => {
    let vivant = true
    window.downloady.app.getVersion().then((v) => vivant && setVersion(v), () => undefined)
    window.downloady.binaries.status().then((b) => vivant && setBins(b), () => undefined)
    const offUpdate = window.downloady.events.onUpdateState((s) => setUpd(s as UpdateState))
    const offBin = window.downloady.events.onBinProgress((raw) => {
      const p = raw as { binary?: string; phase?: string; received?: number; total?: number | null }
      // Deno s'installe en tâche de fond sur le même canal : on ne suit que yt-dlp.
      if (p.binary !== 'yt-dlp') return
      setYtPct(p.phase === 'download' && p.received && p.total ? (p.received / p.total) * 100 : null)
    })
    return () => {
      vivant = false
      offUpdate()
      offBin()
    }
  }, [])

  const checkUpdate = async (): Promise<void> => {
    setUpd({ status: 'checking', version: null, progress: 0, message: null })
    try {
      setUpd((await window.downloady.updates.check()) as UpdateState)
    } catch (e) {
      setUpd({ status: 'none', version: null, progress: 0, message: ipcErrorMessage(e) })
    }
  }

  const updateYtdlp = async (): Promise<void> => {
    setYtBusy(true)
    setYtPct(null)
    setYtDone(null)
    try {
      const v = await window.downloady.binaries.updateYtdlp()
      setBins(await window.downloady.binaries.status())
      if (v) setYtDone(t('ytdlpUpdated', { version: v }))
      else notifyError(t('ytdlpUpdateFailed', { message: t('missing') }))
    } catch (e) {
      notifyError(t('ytdlpUpdateFailed', { message: ipcErrorMessage(e) }))
    } finally {
      setYtBusy(false)
    }
  }

  /** shell.openPath ne lève pas : il renvoie '' ou un message d'erreur. */
  const ouvrir = (action: () => Promise<string>, cleErreur: string): void => {
    action().then(
      (erreur) => erreur && notifyError(t(cleErreur, { message: erreur })),
      (e) => notifyError(t(cleErreur, { message: ipcErrorMessage(e) }))
    )
  }

  // Sobre par construction : sans serveur de mises à jour configuré, le main
  // répond « none » avec un message technique (ou émet « error »). Ce n'est pas
  // une panne pour l'utilisateur, donc ni rouge ni détail — le détail est au journal.
  const updText = !upd
    ? undefined
    : upd.status === 'checking'
      ? t('updateChecking')
      : upd.status === 'available'
        ? t('updateAvailable', { version: upd.version ?? '' })
        : upd.status === 'downloading'
          ? t('updateDownloading', { percent: Math.round(upd.progress) })
          : upd.status === 'ready'
            ? t('updateReady')
            : upd.status === 'none' && !upd.message
              ? t('updateNone')
              : upd.status === 'idle'
                ? undefined
                : t('updateUnavailable')

  const etat = (b: BinaryStatus | undefined, facultatif = false): string =>
    !b
      ? '—'
      : b.installed
        ? (b.version ?? t('installed'))
        : facultatif
          ? `${t('missing')} (${t('optional')})`
          : t('missing')
  const bin = (name: BinaryStatus['name']): BinaryStatus | undefined =>
    bins.find((b) => b.name === name)

  const majEnCours = upd?.status === 'checking' || upd?.status === 'downloading'

  return (
    <>
      <Group>
        <dl className="divide-y divide-border">
          <Fact
            term="Downloady"
            value={version ? `v${version}` : '—'}
            status={updText}
            action={
              upd?.status === 'available' ? (
                <Button size="sm" onClick={() => void window.downloady.updates.download()}>
                  {t('updateDownload')}
                </Button>
              ) : upd?.status === 'ready' ? (
                <Button size="sm" onClick={() => void window.downloady.updates.install()}>
                  {t('updateInstall')}
                </Button>
              ) : (
                <Button variant="outline" size="sm" onClick={checkUpdate} disabled={majEnCours}>
                  {majEnCours && <Loader2 className="h-4 w-4 animate-spin" strokeWidth={1.75} />}
                  {t('updateCheck')}
                </Button>
              )
            }
          />
          <Fact
            term="yt-dlp"
            value={etat(bin('yt-dlp'))}
            status={!ytBusy ? ytDone : null}
            action={
              <Button
                variant="outline"
                size="sm"
                aria-label={`${t('ytdlpUpdate')} yt-dlp`}
                onClick={updateYtdlp}
                disabled={ytBusy}
              >
                {ytBusy && <Loader2 className="h-4 w-4 animate-spin" strokeWidth={1.75} />}
                {t('ytdlpUpdate')}
              </Button>
            }
          >
            {ytBusy && (
              <div className="mt-3">
                <ProgressBar value={ytPct} label={t('ytdlpUpdating')} />
              </div>
            )}
          </Fact>
          <Fact term="ffmpeg" value={etat(bin('ffmpeg'))} />
          {/* ffprobe arrive avec ffmpeg : sa ligne n'apparaît que s'il manque. */}
          {bin('ffprobe')?.installed === false && (
            <Fact term="ffprobe" value={etat(bin('ffprobe'))} />
          )}
          <Fact term="Deno" value={etat(bin('deno'), true)} />
        </dl>
      </Group>

      <div className="mt-4 flex flex-wrap gap-2">
        <Button
          variant="outline"
          onClick={() => ouvrir(window.downloady.system.openLogs, 'logsOpenFailed')}
        >
          {t('logsOpen')}
        </Button>
        <Button
          variant="outline"
          onClick={() => ouvrir(window.downloady.system.openDownloadDir, 'dirOpenFailed')}
        >
          {t('dirOpen')}
        </Button>
      </div>
    </>
  )
}

export function Settings(): React.JSX.Element {
  const { t } = useTranslation('settings')
  const { data, load, update, reset } = useSettings()
  const [tab, setTab] = useState<TabKey>(dernierOnglet)
  const [savedTick, setSavedTick] = useState(0)
  const [confirmReset, setConfirmReset] = useState(false)
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([])

  useEffect(() => {
    if (!data) load().catch((e) => notifyError(t('saveFailed', { message: ipcErrorMessage(e) })))
  }, [data, load, t])

  // Retour discret : « Enregistré » s'efface seul, sans toast.
  useEffect(() => {
    if (!savedTick) return
    const timer = setTimeout(() => setSavedTick(0), 1600)
    return () => clearTimeout(timer)
  }, [savedTick])

  if (!data) {
    return (
      <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" strokeWidth={1.75} />
    )
  }

  /**
   * Enregistre un réglage et rend la valeur RETENUE par le main. L'affichage
   * suit `data`, donc une valeur refusée revient d'elle-même à l'ancienne ; on
   * ne signale que les échecs.
   */
  const save = async <K extends keyof SettingsData>(
    key: K,
    value: SettingsData[K]
  ): Promise<SettingsData[K]> => {
    try {
      const applied = await update({ [key]: value } as Partial<SettingsData>)
      if (applied[key] === value) setSavedTick(Date.now())
      else notifyError(t('refused'))
      return applied[key]
    } catch (e) {
      notifyError(t('saveFailed', { message: ipcErrorMessage(e) }))
      return data[key]
    }
  }
  const set = <K extends keyof SettingsData>(key: K, value: SettingsData[K]): void => {
    void save(key, value)
  }

  const selectTab = (key: TabKey): void => {
    dernierOnglet = key
    setTab(key)
    setConfirmReset(false)
  }
  const onTabKey = (e: React.KeyboardEvent, i: number): void => {
    const pas = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0
    if (!pas) return
    e.preventDefault()
    const j = (i + pas + TABS.length) % TABS.length
    tabRefs.current[j]?.focus()
    selectTab(TABS[j].key)
  }

  const pickDir = async (): Promise<void> => {
    try {
      const dir = await window.downloady.system.pickDirectory()
      if (dir) set('downloadDir', dir)
    } catch (e) {
      notifyError(t('saveFailed', { message: ipcErrorMessage(e) }))
    }
  }
  const openDir = (): void => {
    window.downloady.system.openDownloadDir().then(
      (erreur) => erreur && notifyError(t('dirOpenFailed', { message: erreur })),
      (e) => notifyError(t('dirOpenFailed', { message: ipcErrorMessage(e) }))
    )
  }

  const doReset = async (): Promise<void> => {
    setConfirmReset(false)
    try {
      await reset()
      useUI.getState().notify(t('resetDone'), 'success')
    } catch (e) {
      notifyError(t('saveFailed', { message: ipcErrorMessage(e) }))
    }
  }

  const validateTemplate = (v: string): string | null =>
    !v.includes('%(ext)s')
      ? t('templateNeedExt')
      : /^([a-zA-Z]:|[\\/])/.test(v) || v.split(/[\\/]+/).includes('..')
        ? t('templateNoPath')
        : null
  const validateProxy = (v: string): string | null =>
    v === '' || PROXY_RE.test(v) ? null : t('proxyInvalid')

  const max = data.mediaProfile === 'max'

  return (
    <div className="w-full max-w-[52rem]">
      <div className="mb-5 flex items-center justify-between gap-4">
        <h1 className="text-xl">{t('title')}</h1>
        {/* Retour discret : le texte n'existe que le temps de l'annonce. */}
        <span aria-live="polite" className="text-xs text-muted-foreground">
          {savedTick > 0 && t('saved')}
        </span>
      </div>

      <div
        role="tablist"
        aria-label={t('title')}
        className="no-drag mb-4 flex flex-wrap gap-x-6 border-b border-border"
      >
        {TABS.map(({ key, i18nKey }, i) => (
          <button
            key={key}
            ref={(el) => {
              tabRefs.current[i] = el
            }}
            type="button"
            role="tab"
            id={`settings-tab-${key}`}
            aria-selected={tab === key}
            aria-controls={`settings-panel-${key}`}
            tabIndex={tab === key ? 0 : -1}
            onClick={() => selectTab(key)}
            onKeyDown={(e) => onTabKey(e, i)}
            // Le pseudo-élément invisible réserve la largeur du libellé en gras :
            // la rangée ne bouge pas quand l'onglet actif change.
            data-label={t(i18nKey)}
            className={cn(
              '-mb-px inline-flex flex-col items-center border-b-2 pb-2 text-sm transition-colors duration-100',
              'after:invisible after:h-0 after:overflow-hidden after:font-semibold after:content-[attr(data-label)]',
              tab === key
                ? 'border-primary font-semibold text-foreground'
                : 'border-transparent text-muted-foreground hover:text-foreground'
            )}
          >
            {t(i18nKey)}
          </button>
        ))}
      </div>

      {tab === 'general' && (
        <div role="tabpanel" id="settings-panel-general" aria-labelledby="settings-tab-general">
          <Group>
            <Row label={t('language')} group>
              {(ids) => (
                <Segmented
                  ids={ids}
                  value={data.language}
                  options={LANGUAGES.map((l) => ({ value: l.code, label: l.label }))}
                  onChange={(v) => set('language', v)}
                />
              )}
            </Row>
            <Row label={t('theme')} group>
              {(ids) => (
                <Segmented
                  ids={ids}
                  value={data.theme}
                  options={[
                    { value: 'system', label: t('themeSystem') },
                    { value: 'light', label: t('themeLight') },
                    { value: 'dark', label: t('themeDark') }
                  ]}
                  onChange={(v) => set('theme', v)}
                />
              )}
            </Row>
            <Row label={t('notify')} hint={t('notifyHint')}>
              {(ids) => (
                <Switch
                  ids={ids}
                  checked={data.notifyOnComplete}
                  onChange={(v) => set('notifyOnComplete', v)}
                />
              )}
            </Row>
            <Row label={t('tray')} hint={t('trayHint')}>
              {(ids) => (
                <Switch
                  ids={ids}
                  checked={data.minimizeToTray}
                  onChange={(v) => set('minimizeToTray', v)}
                />
              )}
            </Row>
          </Group>
        </div>
      )}

      {tab === 'download' && (
        <div role="tabpanel" id="settings-panel-download" aria-labelledby="settings-tab-download">
          <Group>
            <Row label={t('dir')} hint={data.downloadDir ?? t('dirDefault')} group>
              {() => (
                <div className="flex items-center gap-1">
                  {data.downloadDir && (
                    <Button
                      variant="ghost"
                      size="icon"
                      className={auSurvol}
                      title={t('dirReset')}
                      aria-label={t('dirReset')}
                      onClick={() => set('downloadDir', null)}
                    >
                      <RotateCcw className="h-4 w-4" strokeWidth={1.75} />
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    size="icon"
                    className={auSurvol}
                    title={t('dirOpen')}
                    aria-label={t('dirOpen')}
                    onClick={openDir}
                  >
                    <FolderOpen className="h-4 w-4" strokeWidth={1.75} />
                  </Button>
                  <Button variant="outline" size="sm" onClick={pickDir}>
                    {t('dirPick')}
                  </Button>
                </div>
              )}
            </Row>
            <Row label={t('template')} hint={t('templateHint')}>
              {(ids) => (
                <div className="flex items-start gap-1">
                  {data.filenameTemplate !== DEFAULT_SETTINGS.filenameTemplate && (
                    <Button
                      variant="ghost"
                      size="icon"
                      className={auSurvol}
                      title={t('templateReset')}
                      aria-label={t('templateReset')}
                      onClick={() => set('filenameTemplate', DEFAULT_SETTINGS.filenameTemplate)}
                    >
                      <RotateCcw className="h-4 w-4" strokeWidth={1.75} />
                    </Button>
                  )}
                  <TextField
                    ids={ids}
                    value={data.filenameTemplate}
                    validate={validateTemplate}
                    onCommit={(v) => save('filenameTemplate', v)}
                  />
                </div>
              )}
            </Row>
            <Row label={t('concurrency')}>
              {(ids) => (
                <Slider
                  ids={ids}
                  value={data.concurrency}
                  min={1}
                  max={10}
                  onCommit={(v) => set('concurrency', v)}
                />
              )}
            </Row>
            <Row label={t('fragments')} hint={t('fragmentsHint')}>
              {(ids) => (
                <Slider
                  ids={ids}
                  value={data.concurrentFragments}
                  min={1}
                  max={16}
                  onCommit={(v) => set('concurrentFragments', v)}
                />
              )}
            </Row>
            <Row label={t('retry')}>
              {(ids) => (
                <Switch
                  ids={ids}
                  checked={data.autoRetryEnabled}
                  onChange={(v) => set('autoRetryEnabled', v)}
                />
              )}
            </Row>
            {/* Masqués plutôt que grisés : deux lignes de moins tant que la reprise est coupée. */}
            {data.autoRetryEnabled && (
              <>
                <Row label={t('retryInterval')}>
                  {(ids) => (
                    <NumberField
                      ids={ids}
                      value={data.autoRetryIntervalSec}
                      min={5}
                      max={3600}
                      suffix={t('seconds')}
                      onCommit={(v) => set('autoRetryIntervalSec', v)}
                    />
                  )}
                </Row>
                <Row label={t('retryAttempts')}>
                  {(ids) => (
                    <Slider
                      ids={ids}
                      value={data.autoRetryMaxAttempts}
                      min={1}
                      max={20}
                      onCommit={(v) => set('autoRetryMaxAttempts', v)}
                    />
                  )}
                </Row>
              </>
            )}
          </Group>
        </div>
      )}

      {tab === 'format' && (
        <div role="tabpanel" id="settings-panel-format" aria-labelledby="settings-tab-format">
          <Group>
            <Row
              label={t('profile')}
              hint={max ? t('profileMaxHint') : t('profileCompatibleHint')}
              group
            >
              {(ids) => (
                <Segmented
                  ids={ids}
                  value={data.mediaProfile}
                  options={[
                    { value: 'compatible', label: t('profileCompatible') },
                    { value: 'max', label: t('profileMax') }
                  ]}
                  onChange={(v) => set('mediaProfile', v)}
                />
              )}
            </Row>
            <Row label={t('audioFormat')} hint={max ? t('forcedByMax') : undefined} group>
              {(ids) => (
                <Segmented
                  ids={ids}
                  value={data.audioFormat}
                  disabled={max}
                  options={[
                    { value: 'mp3', label: 'MP3' },
                    { value: 'm4a', label: 'M4A' }
                  ]}
                  onChange={(v) => set('audioFormat', v)}
                />
              )}
            </Row>
            <Row label={t('container')} hint={max ? t('forcedByMax') : undefined} group>
              {(ids) => (
                <Segmented
                  ids={ids}
                  // En qualité max le main force MKV : on montre ce qui sera réellement produit.
                  value={max ? 'mkv' : data.videoContainer}
                  disabled={max}
                  options={[
                    { value: 'mp4', label: 'MP4' },
                    { value: 'mkv', label: 'MKV' }
                  ]}
                  onChange={(v) => set('videoContainer', v)}
                />
              )}
            </Row>
            <Row label={t('metadata')} hint={t('metadataHint')}>
              {(ids) => (
                <Switch
                  ids={ids}
                  checked={data.embedMetadata}
                  onChange={(v) => set('embedMetadata', v)}
                />
              )}
            </Row>
            <Row label={t('thumbnail')} hint={t('thumbnailHint')}>
              {(ids) => (
                <Switch
                  ids={ids}
                  checked={data.embedThumbnail}
                  onChange={(v) => set('embedThumbnail', v)}
                />
              )}
            </Row>
            <Row label={t('sponsorBlock')}>
              {(ids) => (
                <Switch
                  ids={ids}
                  checked={data.sponsorBlockRemove}
                  onChange={(v) => set('sponsorBlockRemove', v)}
                />
              )}
            </Row>
          </Group>
        </div>
      )}

      {tab === 'network' && (
        <div role="tabpanel" id="settings-panel-network" aria-labelledby="settings-tab-network">
          <Group>
            <Row label={t('speedLimit')} hint={t('speedLimitHint')}>
              {(ids) => (
                <SpeedLimit
                  ids={ids}
                  value={data.speedLimitKbps}
                  t={t}
                  onCommit={(v) => set('speedLimitKbps', v)}
                />
              )}
            </Row>
            <Row label={t('proxy')} hint={t('proxyHint')}>
              {(ids) => (
                <TextField
                  ids={ids}
                  value={data.proxy}
                  placeholder="socks5://127.0.0.1:1080"
                  validate={validateProxy}
                  onCommit={(v) => save('proxy', v)}
                />
              )}
            </Row>
            <Row label={t('cookies')} hint={t('cookiesHint')}>
              {(ids) => (
                <select
                  id={ids.id}
                  aria-describedby={ids.describedBy}
                  className={inputClass}
                  value={data.cookiesFromBrowser}
                  onChange={(e) => set('cookiesFromBrowser', e.target.value)}
                >
                  <option value="">{t('cookiesNone')}</option>
                  {BROWSERS.map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
              )}
            </Row>
          </Group>
        </div>
      )}

      {tab === 'advanced' && (
        <div role="tabpanel" id="settings-panel-advanced" aria-labelledby="settings-tab-advanced">
          <Group>
            <Row label={t('ytFallback')} hint={t('ytFallbackHint')}>
              {(ids) => (
                <Switch
                  ids={ids}
                  checked={data.youtubeClientFallback}
                  onChange={(v) => set('youtubeClientFallback', v)}
                />
              )}
            </Row>
            <Row label={t('channel')} hint={t('channelHint')} group>
              {(ids) => (
                <Segmented
                  ids={ids}
                  value={data.ytdlpChannel}
                  options={[
                    { value: 'stable', label: t('channelStable') },
                    { value: 'nightly', label: t('channelNightly') }
                  ]}
                  onChange={(v) => set('ytdlpChannel', v)}
                />
              )}
            </Row>
            <Row label={t('autoUpdate')} hint={t('autoUpdateHint')}>
              {(ids) => (
                <Switch
                  ids={ids}
                  checked={data.autoUpdateYtdlp}
                  onChange={(v) => set('autoUpdateYtdlp', v)}
                />
              )}
            </Row>
            <Row label={t('reset')} hint={confirmReset ? t('resetConfirm') : undefined} group>
              {() =>
                confirmReset ? (
                  <div className="flex items-center gap-2">
                    {/* Le focus va sur « Annuler » : une touche Entrée répétée ne doit rien effacer. */}
                    <Button
                      variant="ghost"
                      size="sm"
                      autoFocus
                      onClick={() => setConfirmReset(false)}
                    >
                      {t('cancel')}
                    </Button>
                    <Button variant="destructive" size="sm" onClick={doReset}>
                      {t('resetYes')}
                    </Button>
                  </div>
                ) : (
                  <Button variant="outline" size="sm" onClick={() => setConfirmReset(true)}>
                    {t('resetAction')}
                  </Button>
                )
              }
            </Row>
          </Group>
        </div>
      )}

      <div
        role="tabpanel"
        id="settings-panel-about"
        aria-labelledby="settings-tab-about"
        hidden={tab !== 'about'}
      >
        <About t={t} />
      </div>
    </div>
  )
}
