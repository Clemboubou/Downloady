import { useEffect, useState } from 'react'
import {
  Home as HomeIcon,
  FolderDown,
  Download,
  Globe,
  Settings as SettingsIcon,
  Minus,
  Square,
  X,
  Moon,
  Sun,
  Loader2
} from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useUI, type Screen } from './stores/useUI'
import { useDownloads } from './stores/useDownloads'
import { useSettings } from './stores/useSettings'
import { applyLanguage } from './lib/i18n'
import { Home } from '@screens/Home'
import { Downloads } from '@screens/Downloads'
import { Setup } from '@screens/Setup'
import { Settings } from '@screens/Settings'
import { Browser } from '@screens/Browser'
import { MyFiles } from '@screens/MyFiles'

const NAV: { key: Screen; i18nKey: string; icon: typeof HomeIcon }[] = [
  { key: 'home', i18nKey: 'nav_home', icon: HomeIcon },
  { key: 'files', i18nKey: 'nav_files', icon: FolderDown },
  { key: 'downloads', i18nKey: 'nav_downloads', icon: Download },
  { key: 'browser', i18nKey: 'nav_browser', icon: Globe },
  { key: 'settings', i18nKey: 'nav_settings', icon: SettingsIcon }
]

function App(): React.JSX.Element {
  const { t } = useTranslation()
  const { screen, setScreen, dark, toggleTheme } = useUI()
  const notice = useUI((s) => s.notice)
  const setNotice = useUI((s) => s.setNotice)
  const initDownloads = useDownloads((s) => s.init)
  const activeCount = useDownloads((s) =>
    s.items.filter((i) => i.status === 'downloading' || i.status === 'pending' || i.status === 'paused').length
  )
  const [ready, setReady] = useState<boolean | null>(null)
  const [version, setVersion] = useState('')

  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark)
  }, [dark])

  useEffect(() => {
    window.downloady.app.getVersion().then(setVersion).catch(() => setVersion('?'))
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
    window.downloady.deepLink.consume().then((url) => {
      if (url) handle(url)
    })
    return unsub
  }, [setScreen])

  useEffect(() => {
    if (ready) {
      initDownloads()
      // Applique le thème persisté au démarrage.
      useSettings
        .getState()
        .load()
        .then(() => {
          const s = useSettings.getState().data
          const theme = s?.theme ?? 'dark'
          const wantDark =
            theme === 'dark' ||
            (theme === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches)
          if (wantDark !== dark) toggleTheme()
          if (s?.language) applyLanguage(s.language)
        })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, initDownloads])

  if (ready === null) {
    return (
      <div className="flex h-full items-center justify-center bg-background text-foreground">
        <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
      </div>
    )
  }

  return (
    <div className="flex h-full flex-col bg-background text-foreground">
      {/* Barre de titre custom */}
      <header className="drag-window flex h-9 items-center justify-between border-b border-border pl-3">
        <span className="text-xs font-medium text-muted-foreground">Downloady</span>
        <div className="no-drag flex h-full">
          <button
            onClick={() => window.downloady.window.minimize()}
            className="flex w-11 items-center justify-center hover:bg-muted"
          >
            <Minus className="h-3.5 w-3.5" />
          </button>
          <button
            onClick={() => window.downloady.window.maximize()}
            className="flex w-11 items-center justify-center hover:bg-muted"
          >
            <Square className="h-3 w-3" />
          </button>
          <button
            onClick={() => window.downloady.window.close()}
            className="flex w-11 items-center justify-center hover:bg-destructive hover:text-destructive-foreground"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </header>

      <div className="flex min-h-0 flex-1">
        {/* Rail latéral */}
        <nav className="flex w-[5.5rem] flex-col items-center gap-1 border-r border-border py-3">
          {NAV.map(({ key, i18nKey, icon: Icon }) => (
            <button
              key={key}
              onClick={() => setScreen(key)}
              title={t(i18nKey)}
              className={`relative flex w-16 flex-col items-center gap-1 rounded-md py-2 text-[0.65rem] transition-colors ${
                screen === key
                  ? 'bg-accent text-accent-foreground'
                  : 'text-muted-foreground hover:bg-muted'
              }`}
            >
              <Icon className="h-5 w-5" />
              {t(i18nKey)}
              {key === 'downloads' && activeCount > 0 && (
                <span className="absolute right-2 top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-red-500 px-1 text-[0.6rem] font-semibold text-white">
                  {activeCount}
                </span>
              )}
            </button>
          ))}
          <div className="mt-auto flex flex-col items-center gap-2">
            <button
              onClick={() => {
                toggleTheme()
                // Persiste le choix (clair/sombre) dans les réglages.
                useSettings.getState().update({ theme: dark ? 'light' : 'dark' })
              }}
              className="flex h-9 w-9 items-center justify-center rounded-md text-muted-foreground hover:bg-muted"
              title="Thème"
            >
              {dark ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </button>
            <span className="text-[0.6rem] text-muted-foreground">v{version}</span>
          </div>
        </nav>

        {/* Contenu */}
        <main className="flex-1 overflow-auto p-8">
          {!ready ? (
            <Setup onReady={() => setReady(true)} />
          ) : screen === 'home' ? (
            <Home />
          ) : screen === 'downloads' ? (
            <Downloads />
          ) : screen === 'settings' ? (
            <Settings />
          ) : screen === 'browser' ? (
            <Browser />
          ) : screen === 'files' ? (
            <MyFiles />
          ) : (
            <Placeholder screen={screen} />
          )}
        </main>
      </div>

      {/* Bandeau d'erreur : sans lui, un échec côté main restait invisible. */}
      {notice && (
        <div className="no-drag fixed bottom-4 left-1/2 z-50 flex max-w-xl -translate-x-1/2 items-start gap-3 rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive shadow-lg">
          <span className="min-w-0 break-words">{notice}</span>
          <button
            onClick={() => setNotice(null)}
            className="shrink-0 opacity-70 hover:opacity-100"
            title="Fermer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}
    </div>
  )
}

function Placeholder({ screen }: { screen: Screen }): React.JSX.Element {
  const labels: Record<Screen, string> = {
    home: 'Accueil',
    files: 'Mes fichiers',
    downloads: 'Téléchargements',
    browser: 'Navigateur',
    settings: 'Paramètres'
  }
  return (
    <div className="mx-auto max-w-2xl">
      <h1 className="text-2xl font-semibold">{labels[screen]}</h1>
      <p className="mt-2 text-sm text-muted-foreground">
        Écran prévu dans une phase ultérieure.
      </p>
    </div>
  )
}

export default App
