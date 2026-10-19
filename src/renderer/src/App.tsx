import { useEffect, useState } from 'react'
import {
  Home as HomeIcon,
  FolderDown,
  Download,
  Settings as SettingsIcon,
  Minus,
  Square,
  Copy,
  X,
  Moon,
  Sun,
  Monitor,
  Loader2,
  CircleArrowUp
} from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useUI, reportIpcError, type Screen } from './stores/useUI'
import { useDownloads } from './stores/useDownloads'
import { useSettings } from './stores/useSettings'
import { applyLanguage } from './lib/i18n'
import { cn } from './lib/utils'
import {
  applyDarkClass,
  cacheThemePref,
  cachedThemePref,
  nextThemePref,
  resolveDark,
  systemDarkQuery,
  type ThemePref
} from './lib/theme'
import { Toaster } from './components/Toaster'
import { ErrorBoundary } from './components/ErrorBoundary'
import { Home } from '@screens/Home'
import { Downloads } from '@screens/Downloads'
import { Setup } from '@screens/Setup'
import { Settings } from '@screens/Settings'
import { MyFiles } from '@screens/MyFiles'
import type { UpdateState } from '../../shared/ipc'

// L'ordre fait foi pour les raccourcis Ctrl+1…4.
const NAV: { key: Screen; i18nKey: string; icon: typeof HomeIcon }[] = [
  { key: 'home', i18nKey: 'nav_home', icon: HomeIcon },
  { key: 'files', i18nKey: 'nav_files', icon: FolderDown },
  { key: 'downloads', i18nKey: 'nav_downloads', icon: Download },
  { key: 'settings', i18nKey: 'nav_settings', icon: SettingsIcon }
]

const THEME_ICON: Record<ThemePref, typeof HomeIcon> = { system: Monitor, light: Sun, dark: Moon }

const SCREENS: Record<Screen, () => React.JSX.Element> = {
  home: Home,
  files: MyFiles,
  downloads: Downloads,
  settings: Settings
}

/** Barre de titre de la fenêtre sans cadre : déplacement, mise à jour prête, contrôles. */
function TitleBar(): React.JSX.Element {
  const { t } = useTranslation('common')
  const [maximized, setMaximized] = useState(false)
  const [update, setUpdate] = useState<UpdateState | null>(null)

  useEffect(() => {
    // L'état réel vient du main : la fenêtre s'agrandit aussi sans passer par
    // notre bouton (Win+↑, glisser en haut de l'écran, double-clic système).
    window.downloady.window
      .isMaximized()
      .then(setMaximized)
      .catch(() => undefined)
    return window.downloady.events.onWindowMaximized(setMaximized)
  }, [])

  useEffect(
    () => window.downloady.events.onUpdateState((s) => setUpdate(s as UpdateState)),
    []
  )

  const toggleMaximize = (): void => {
    window.downloady.window.maximize().catch((e) => reportIpcError(t('win_maximize'), e))
  }

  const ctrl = 'flex w-[46px] items-center justify-center text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:-outline-offset-2'

  return (
    <header
      // Sous Windows la zone « drag » gère déjà le double-clic ; ce gestionnaire
      // couvre les plateformes où l'événement arrive jusqu'à la page.
      onDoubleClick={(e) => {
        if (e.target === e.currentTarget) toggleMaximize()
      }}
      className="drag-window flex h-8 shrink-0 items-center justify-between bg-card pl-4"
    >
      <span className="pointer-events-none text-xs text-muted-foreground">Downloady</span>
      <div className="no-drag flex h-full items-center">
        {/* Discret : une pastille dans la barre, jamais de fenêtre modale. */}
        {update?.status === 'ready' && (
          <button
            type="button"
            onClick={() =>
              window.downloady.updates.install().catch((e) => reportIpcError(t('update_failed'), e))
            }
            title={t('update_restart')}
            className="mr-2 flex h-6 items-center gap-1.5 rounded-md bg-primary px-2 text-xs font-semibold text-primary-foreground hover:brightness-95"
          >
            <CircleArrowUp className="h-3.5 w-3.5" aria-hidden="true" />
            {update.version
              ? t('update_ready_version', { version: update.version })
              : t('update_ready')}
          </button>
        )}
        <button
          type="button"
          onClick={() => window.downloady.window.minimize()}
          title={t('win_minimize')}
          aria-label={t('win_minimize')}
          className={cn(ctrl, 'h-full')}
        >
          <Minus className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          onClick={toggleMaximize}
          title={t(maximized ? 'win_restore' : 'win_maximize')}
          aria-label={t(maximized ? 'win_restore' : 'win_maximize')}
          className={cn(ctrl, 'h-full')}
        >
          {maximized ? <Copy className="h-3 w-3 -scale-x-100" /> : <Square className="h-3 w-3" />}
        </button>
        <button
          type="button"
          onClick={() => window.downloady.window.close()}
          title={t('win_close')}
          aria-label={t('win_close')}
          className={cn(
            ctrl,
            'h-full hover:bg-destructive hover:text-destructive-foreground'
          )}
        >
          <X className="h-4 w-4" />
        </button>
      </div>
    </header>
  )
}

function App(): React.JSX.Element {
  const { t } = useTranslation()
  const { t: tc } = useTranslation('common')
  const screen = useUI((s) => s.screen)
  const setScreen = useUI((s) => s.setScreen)
  const dark = useUI((s) => s.dark)
  const setDark = useUI((s) => s.setDark)
  const theme = useSettings((s) => s.data?.theme)
  const language = useSettings((s) => s.data?.language)
  const initDownloads = useDownloads((s) => s.init)
  const activeCount = useDownloads(
    (s) =>
      s.items.filter(
        (i) => i.status === 'downloading' || i.status === 'pending' || i.status === 'paused'
      ).length
  )
  const [ready, setReady] = useState<boolean | null>(null)
  const [version, setVersion] = useState('')

  useEffect(() => {
    applyDarkClass(dark)
  }, [dark])

  // Le réglage `theme` est la seule source de vérité : `dark` en est dérivé.
  // En mode « système », on suit l'OS en direct (bascule jour/nuit de Windows).
  useEffect(() => {
    if (!theme) return
    cacheThemePref(theme)
    setDark(resolveDark(theme))
    if (theme !== 'system') return
    const mq = systemDarkQuery()
    const sync = (): void => setDark(mq.matches)
    mq.addEventListener('change', sync)
    return () => mq.removeEventListener('change', sync)
  }, [theme, setDark])

  useEffect(() => {
    if (language) applyLanguage(language)
  }, [language])

  useEffect(() => {
    window.downloady.app.getVersion().then(setVersion).catch(() => setVersion(''))
    // Réglages chargés tout de suite (thème, langue), sans attendre les binaires :
    // l'écran d'installation doit lui aussi respecter le thème choisi.
    useSettings
      .getState()
      .load()
      .catch(() => undefined)
    window.downloady.binaries
      .status()
      .then((s) =>
        setReady(
          // ffprobe compte parmi les indispensables : yt-dlp l'épingle via
          // --ffmpeg-location et sans lui le post-traitement se dégrade en silence.
          s
            .filter((b) => b.name === 'yt-dlp' || b.name === 'ffmpeg' || b.name === 'ffprobe')
            .every((b) => b.installed)
        )
      )
      .catch(() => setReady(false))
  }, [])

  // Deep-links downloady:// → préremplit l'accueil et lance l'extraction.
  useEffect(() => {
    const handle = (url: string): void => {
      useUI.getState().setPendingExtractUrl(url)
      setScreen('home')
    }
    const unsub = window.downloady.events.onDeepLink(handle)
    window.downloady.deepLink
      .consume()
      .then((url) => {
        if (url) handle(url)
      })
      .catch(() => undefined)
    return unsub
  }, [setScreen])

  useEffect(() => {
    if (ready) initDownloads().catch((e) => reportIpcError(t('nav_downloads'), e))
    // `t` volontairement hors dépendances : changer de langue ne doit pas relancer l'init.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, initDownloads])

  // Raccourcis : Ctrl+1…4 pour les écrans, Ctrl+, pour les réglages.
  useEffect(() => {
    if (!ready) return
    const onKey = (e: KeyboardEvent): void => {
      // altKey exclu : sous Windows, AltGr est vu comme Ctrl+Alt (AltGr+2 = « ~ » en AZERTY).
      if (!e.ctrlKey || e.altKey || e.metaKey) return
      // `code` et non `key` : sur un clavier AZERTY la rangée du haut donne « & é " ' ( ».
      const m = /^(?:Digit|Numpad)([1-4])$/.exec(e.code)
      const cible = m ? NAV[Number(m[1]) - 1].key : e.key === ',' ? 'settings' : null
      if (!cible) return
      e.preventDefault()
      setScreen(cible)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [ready, setScreen])

  // Avant le chargement des réglages, le bouton reflète le dernier choix connu.
  const themePref: ThemePref = theme ?? cachedThemePref()
  const ThemeIcon = THEME_ICON[themePref]
  const themeLabel = tc(`theme_${themePref}`)
  const cycleTheme = (): void => {
    // On passe par le réglage persistant (et non par un simple basculement
    // clair/sombre) : le bouton ne peut plus écraser « système » à l'insu de
    // l'utilisateur, et l'écran Paramètres reste d'accord avec lui.
    useSettings
      .getState()
      .update({ theme: nextThemePref(themePref) })
      .catch((e) => reportIpcError(tc('theme_failed'), e))
  }

  const ActiveScreen = SCREENS[screen]

  return (
    <div className="flex h-full flex-col bg-card text-foreground">
      <TitleBar />

      <div className="flex min-h-0 flex-1">
        {/* Barre latérale : libellés en clair, repliée en icônes sous 900 px. */}
        <nav
          aria-label={tc('nav_label')}
          className="flex w-52 shrink-0 flex-col gap-0.5 bg-card px-2 pb-2 pt-1 max-[900px]:w-12 max-[900px]:px-1.5"
        >
          {NAV.map(({ key, i18nKey, icon: Icon }, index) => {
            const active = ready === true && screen === key
            const badge = key === 'downloads' && activeCount > 0
            return (
              <button
                key={key}
                type="button"
                onClick={() => setScreen(key)}
                // Tant que les binaires manquent, seul l'écran d'installation existe.
                disabled={!ready}
                title={`${t(i18nKey)} (Ctrl+${index + 1})`}
                aria-current={active ? 'page' : undefined}
                className={cn(
                  'relative flex h-8 items-center gap-3 rounded-md px-2.5 text-left text-sm transition-colors duration-100 disabled:pointer-events-none disabled:opacity-40 max-[900px]:justify-center max-[900px]:px-0',
                  active
                    ? 'bg-accent font-semibold text-foreground'
                    : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground'
                )}
              >
                {/* Repère de l'écran actif : le seul endroit du rail qui porte l'accent. */}
                {active && (
                  <span
                    aria-hidden="true"
                    className="absolute inset-y-2 left-0 w-[3px] rounded-full bg-primary"
                  />
                )}
                <Icon className="h-4 w-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate max-[900px]:hidden">{t(i18nKey)}</span>
                {badge && (
                  <span
                    aria-label={tc('active_downloads', { count: activeCount })}
                    className="text-xs font-semibold text-foreground max-[900px]:absolute max-[900px]:right-0.5 max-[900px]:top-0 max-[900px]:text-[0.625rem]"
                  >
                    {activeCount > 99 ? '99+' : activeCount}
                  </span>
                )}
              </button>
            )
          })}
          <div className="mt-auto flex items-center justify-between pl-2.5 max-[900px]:flex-col max-[900px]:gap-1 max-[900px]:pl-0">
            {version && (
              <span className="text-xs text-muted-foreground max-[900px]:hidden">v{version}</span>
            )}
            <button
              type="button"
              onClick={cycleTheme}
              title={themeLabel}
              aria-label={themeLabel}
              className="flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground transition-colors duration-100 hover:bg-accent hover:text-foreground"
            >
              <ThemeIcon className="h-4 w-4" strokeWidth={1.75} />
            </button>
          </div>
        </nav>
        {/* Contenu. `key` : chaque écran repart en haut de page, avec un fondu. */}
        <main
          key={ready ? screen : 'setup'}
          className="animate-screen-in min-w-0 flex-1 overflow-auto rounded-tl-xl border-l border-t border-border bg-background px-8 py-6"
        >
          {ready === null ? (
            <div className="flex h-full items-center justify-center">
              <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
            </div>
          ) : (
            <ErrorBoundary>
              {ready ? <ActiveScreen /> : <Setup onReady={() => setReady(true)} />}
            </ErrorBoundary>
          )}
        </main>
      </div>

      {/* Toasts + bandeau d'erreur : sans eux, un échec côté main restait invisible. */}
      <Toaster />
    </div>
  )
}

export default App
