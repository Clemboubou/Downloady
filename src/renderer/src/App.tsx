import { useEffect, useState } from 'react'
import { Home, FolderDown, Download, Globe, Settings, Minus, Square, X, Moon, Sun } from 'lucide-react'

const NAV = [
  { key: 'home', label: 'Accueil', icon: Home },
  { key: 'files', label: 'Mes fichiers', icon: FolderDown },
  { key: 'downloads', label: 'Téléchargements', icon: Download },
  { key: 'browser', label: 'Navigateur', icon: Globe },
  { key: 'settings', label: 'Paramètres', icon: Settings }
]

function App(): React.JSX.Element {
  const [active, setActive] = useState('home')
  const [dark, setDark] = useState(true)
  const [version, setVersion] = useState('')

  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark)
  }, [dark])

  useEffect(() => {
    window.downloady.app.getVersion().then(setVersion).catch(() => setVersion('?'))
  }, [])

  return (
    <div className="flex h-full flex-col bg-background text-foreground">
      {/* Barre de titre custom (frameless) */}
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
          {NAV.map(({ key, label, icon: Icon }) => (
            <button
              key={key}
              onClick={() => setActive(key)}
              title={label}
              className={`flex w-16 flex-col items-center gap-1 rounded-md py-2 text-[0.65rem] transition-colors ${
                active === key
                  ? 'bg-accent text-accent-foreground'
                  : 'text-muted-foreground hover:bg-muted'
              }`}
            >
              <Icon className="h-5 w-5" />
              {label}
            </button>
          ))}
          <div className="mt-auto flex flex-col items-center gap-2">
            <button
              onClick={() => setDark((d) => !d)}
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
          <div className="mx-auto max-w-2xl">
            <h1 className="text-2xl font-semibold">Downloady</h1>
            <p className="mt-2 text-sm text-muted-foreground">
              Écran actif : <span className="font-medium text-foreground">{active}</span>. Squelette
              Phase 0 — le scaffold Electron + React + Tailwind fonctionne.
            </p>
            <div className="mt-6 rounded-lg border border-border bg-card p-6 text-card-foreground">
              <p className="text-sm">
                Prochaine étape (Phase 1) : coller une URL → analyse yt-dlp → sélection du format →
                téléchargement.
              </p>
            </div>
          </div>
        </main>
      </div>
    </div>
  )
}

export default App
