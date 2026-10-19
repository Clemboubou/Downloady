import { Component, type ErrorInfo, type ReactNode } from 'react'
import { RefreshCw, RotateCw, TriangleAlert } from 'lucide-react'
import i18n from '@lib/i18n'
import { Button } from '@components/ui/button'

interface Props {
  children: ReactNode
}

interface State {
  error: Error | null
}

/**
 * Filet de sécurité autour d'un écran.
 *
 * POURQUOI : sans lui, une exception pendant le rendu d'un écran démonte tout
 * l'arbre React — fenêtre blanche, barre de titre comprise, donc plus aucun
 * moyen de fermer ou de changer d'écran. Ici seule la zone de contenu est
 * remplacée ; App remonte ce composant (`key`) à chaque changement d'écran,
 * ce qui efface l'erreur.
 */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null }

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    // Seule trace disponible : la console (DevTools), le renderer n'écrit pas de journal.
    console.error('[écran]', error, info.componentStack)
  }

  render(): ReactNode {
    const { error } = this.state
    if (!error) return this.props.children
    return (
      <div role="alert" className="mx-auto flex max-w-md flex-col items-center gap-4 pt-24 text-center">
        <TriangleAlert className="h-8 w-8 text-warning" aria-hidden="true" />
        <h1 className="text-lg font-semibold">{i18n.t('common:crash_title')}</h1>
        <p className="selectable max-h-32 w-full overflow-auto break-words text-xs text-muted-foreground">
          {error.message || String(error)}
        </p>
        <div className="flex gap-2">
          <Button variant="outline" size="sm" onClick={() => this.setState({ error: null })}>
            <RotateCw className="h-3.5 w-3.5" /> {i18n.t('common:crash_retry')}
          </Button>
          <Button size="sm" onClick={() => window.location.reload()}>
            <RefreshCw className="h-3.5 w-3.5" /> {i18n.t('common:crash_reload')}
          </Button>
        </div>
      </div>
    )
  }
}
