import { useEffect, useRef, useState } from 'react'
import {
  ArrowLeft,
  ArrowRight,
  RotateCw,
  X,
  Search,
  Download,
  Radio,
  Loader2
} from 'lucide-react'
import { Button } from '@components/ui/button'
import { cn } from '@lib/utils'
import { useUI } from '../stores/useUI'
import type { BrowserNavState, DetectedMedia } from '../../../shared/ipc'

export function Browser(): React.JSX.Element {
  const viewRef = useRef<HTMLDivElement>(null)
  const [address, setAddress] = useState('')
  /**
   * V7 : l'effet ci-dessous est monté une seule fois ([]), son callback figeait
   * donc `editing` à sa valeur initiale (false) — la barre d'adresse était
   * réécrite à chaque événement de navigation, en plein milieu de la saisie.
   * Une ref est lue à l'instant de l'événement, pas capturée au montage ; et
   * comme cet indicateur ne change rien à l'affichage, il n'a pas à être un état.
   */
  const editingRef = useRef(false)
  const setEditing = (v: boolean): void => {
    editingRef.current = v
  }
  const [nav, setNav] = useState<BrowserNavState | null>(null)
  const [media, setMedia] = useState<DetectedMedia[]>([])
  const setScreen = useUI((s) => s.setScreen)

  // Positionne la vue native sur le conteneur et la montre/masque.
  useEffect(() => {
    const el = viewRef.current
    if (!el) return
    const updateBounds = (): void => {
      const r = el.getBoundingClientRect()
      window.downloady.browser.setBounds({ x: r.x, y: r.y, width: r.width, height: r.height })
    }
    window.downloady.browser.show().then(updateBounds)
    updateBounds()

    const ro = new ResizeObserver(updateBounds)
    ro.observe(el)
    window.addEventListener('resize', updateBounds)

    const unNav = window.downloady.events.onBrowserNav((s) => {
      const state = s as BrowserNavState
      setNav(state)
      if (!editingRef.current) setAddress(state.url)
    })
    const unMedia = window.downloady.events.onBrowserMedia((m) => {
      const item = m as DetectedMedia
      setMedia((prev) => (prev.some((p) => p.url === item.url) ? prev : [item, ...prev].slice(0, 30)))
    })

    return () => {
      ro.disconnect()
      window.removeEventListener('resize', updateBounds)
      unNav()
      unMedia()
      window.downloady.browser.hide()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const go = (value?: string): void => {
    const v = (value ?? address).trim()
    if (!v) return
    setMedia([])
    window.downloady.browser.clearMedia()
    window.downloady.browser.navigate(v)
    setEditing(false)
    ;(document.activeElement as HTMLElement)?.blur()
  }

  const shortcuts = [
    { label: 'YouTube', url: 'https://www.youtube.com' },
    { label: 'Vimeo', url: 'https://vimeo.com' },
    { label: 'SoundCloud', url: 'https://soundcloud.com' },
    { label: 'Dailymotion', url: 'https://www.dailymotion.com' }
  ]

  return (
    <div className="flex h-full flex-col gap-2">
      {/* Barre de navigation */}
      <div className="no-drag flex items-center gap-1">
        <Button
          variant="ghost"
          size="icon"
          disabled={!nav?.canGoBack}
          onClick={() => window.downloady.browser.back()}
        >
          <ArrowLeft className="h-4 w-4" />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          disabled={!nav?.canGoForward}
          onClick={() => window.downloady.browser.forward()}
        >
          <ArrowRight className="h-4 w-4" />
        </Button>
        {nav?.loading ? (
          <Button variant="ghost" size="icon" onClick={() => window.downloady.browser.stop()}>
            <X className="h-4 w-4" />
          </Button>
        ) : (
          <Button variant="ghost" size="icon" onClick={() => window.downloady.browser.reload()}>
            <RotateCw className="h-4 w-4" />
          </Button>
        )}
        <div className="flex flex-1 items-center gap-2 rounded-md border border-border bg-background px-2">
          {nav?.loading ? (
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-muted-foreground" />
          ) : (
            <Search className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          )}
          <input
            value={address}
            onFocus={() => setEditing(true)}
            onBlur={() => setEditing(false)}
            onChange={(e) => setAddress(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && go()}
            placeholder="Rechercher ou saisir une URL"
            className="flex-1 bg-transparent py-1.5 text-sm outline-none"
          />
        </div>
      </div>

      {/* Raccourcis (avant première navigation) */}
      {!nav?.url && (
        <div className="flex flex-wrap gap-2">
          {shortcuts.map((s) => (
            <button
              key={s.url}
              onClick={() => go(s.url)}
              className="no-drag rounded-md border border-border bg-card px-3 py-1.5 text-xs hover:bg-muted"
            >
              {s.label}
            </button>
          ))}
        </div>
      )}

      {/* Zone vue native + panneau média */}
      <div className="flex min-h-0 flex-1 gap-2">
        <div ref={viewRef} className="min-w-0 flex-1 rounded-md border border-border bg-black/5" />

        <aside className="flex w-72 shrink-0 flex-col rounded-md border border-border bg-card">
          <div className="flex items-center gap-2 border-b border-border p-2 text-sm font-medium">
            <Radio className={cn('h-4 w-4', media.length > 0 && 'text-emerald-500')} />
            Médias détectés
            {media.length > 0 && (
              <span className="ml-auto rounded-full bg-emerald-500 px-1.5 text-xs text-white">
                {media.length}
              </span>
            )}
          </div>
          <div className="flex-1 overflow-auto p-2">
            {media.length === 0 ? (
              <p className="p-4 text-center text-xs text-muted-foreground">
                Lance la lecture d’une vidéo ; les liens détectés apparaîtront ici.
              </p>
            ) : (
              <div className="flex flex-col gap-2">
                {media.map((m) => (
                  <div key={m.url} className="rounded-md border border-border p-2">
                    <div className="truncate text-xs font-medium" title={m.url}>
                      {m.type.toUpperCase()}
                    </div>
                    <div className="truncate text-[0.65rem] text-muted-foreground" title={m.url}>
                      {m.url}
                    </div>
                    <Button
                      size="sm"
                      className="mt-1.5 w-full"
                      onClick={() => {
                        window.downloady.browser.downloadMedia({
                          url: m.url,
                          title: m.pageTitle,
                          pageUrl: m.pageUrl,
                          // Le type détecté décide du format demandé (audio vs vidéo).
                          type: m.type
                        })
                        setScreen('downloads')
                      }}
                    >
                      <Download className="h-3.5 w-3.5" /> Télécharger
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </aside>
      </div>
    </div>
  )
}
