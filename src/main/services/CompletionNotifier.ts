import { Notification } from 'electron'
import type { DownloadItem, DownloadStatus } from '../../shared/ipc'
import { RETRY_MESSAGE_PREFIX } from './DownloadsDB'

interface NotifierOptions {
  /** Réglage « notifyOnComplete », relu à chaque envoi (modifiable à chaud). */
  enabled: () => boolean
  language: () => string
  /** La fenêtre est-elle visible ET au premier plan ? */
  windowFocused: () => boolean
  onClick: () => void
  onError?: (message: string) => void
}

/** États depuis lesquels une fin (succès ou échec) est un vrai événement. */
const EN_COURS: readonly DownloadStatus[] = ['pending', 'downloading', 'processing']
/** Délai de regroupement : une playlist qui se termine ne doit donner qu'UNE notification. */
const GROUPING_MS = 2500
/** Titres listés dans le corps ; au-delà, « … ». */
const MAX_TITRES = 3

/**
 * Notification système quand un téléchargement (ou une conversion) se termine
 * ou échoue.
 *
 * POURQUOI suivre le dernier état de chaque ligne : `onUpdated` est émis à
 * chaque changement, y compris quand une ligne DÉJÀ terminée est réémise. Seule
 * la transition « en cours → terminé/erreur » mérite une notification.
 */
export class CompletionNotifier {
  private readonly dernierEtat = new Map<string, DownloadStatus>()
  private reussis: string[] = []
  private echoues: string[] = []
  private timer: NodeJS.Timeout | null = null
  /** Référence gardée : une Notification ramassée par le GC perd son clic. */
  private courante: Notification | null = null

  constructor(private readonly opts: NotifierOptions) {}

  /** Lignes déjà en base au démarrage : elles ne doivent rien déclencher. */
  seed(items: DownloadItem[]): void {
    for (const i of items) this.dernierEtat.set(i.id, i.status)
  }

  /** Ligne supprimée : plus rien à suivre. */
  forget(id: string): void {
    this.dernierEtat.delete(id)
  }

  track(item: DownloadItem): void {
    const avant = this.dernierEtat.get(item.id)
    this.dernierEtat.set(item.id, item.status)
    if (!avant || avant === item.status || !EN_COURS.includes(avant)) return

    if (item.status === 'completed') {
      this.reussis.push(item.title)
    } else if (item.status === 'error') {
      // La file passe brièvement par 'error' avec ce message quand elle a
      // programmé une nouvelle tentative : ce n'est pas un échec définitif.
      if (item.errorMessage?.startsWith(RETRY_MESSAGE_PREFIX)) return
      this.echoues.push(item.title)
    } else {
      return
    }
    if (!this.timer) this.timer = setTimeout(() => this.flush(), GROUPING_MS)
  }

  private flush(): void {
    this.timer = null
    const reussis = this.reussis
    const echoues = this.echoues
    this.reussis = []
    this.echoues = []
    if (reussis.length + echoues.length === 0) return
    // Fenêtre au premier plan : l'utilisateur voit déjà la ligne changer d'état.
    if (!this.opts.enabled() || this.opts.windowFocused()) return

    try {
      if (!Notification.isSupported()) return
      const en = this.opts.language() === 'en'
      const n = new Notification({
        title: this.titre(reussis.length, echoues.length, en),
        body: this.corps([...echoues, ...reussis])
      })
      n.on('click', () => this.opts.onClick())
      n.on('close', () => {
        if (this.courante === n) this.courante = null
      })
      this.courante = n
      n.show()
    } catch (e) {
      this.opts.onError?.(e instanceof Error ? e.message : String(e))
    }
  }

  private titre(ok: number, ko: number, en: boolean): string {
    if (ko === 0) {
      if (ok === 1) return en ? 'Download complete' : 'Téléchargement terminé'
      return en ? `${ok} downloads complete` : `${ok} téléchargements terminés`
    }
    if (ok === 0) {
      if (ko === 1) return en ? 'Download failed' : 'Échec du téléchargement'
      return en ? `${ko} downloads failed` : `${ko} téléchargements en échec`
    }
    return en ? `${ok} complete, ${ko} failed` : `${ok} terminé(s), ${ko} en échec`
  }

  private corps(titres: string[]): string {
    const lignes = titres.slice(0, MAX_TITRES).map((t) => (t.length > 80 ? `${t.slice(0, 79)}…` : t))
    if (titres.length > MAX_TITRES) lignes.push('…')
    return lignes.join('\n')
  }

  /** À l'arrêt : aucune notification ne doit partir d'une app en train de quitter. */
  dispose(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.reussis = []
    this.echoues = []
  }
}
