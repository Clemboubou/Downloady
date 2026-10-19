import type { DownloadItem, DownloadProgress } from '../../shared/ipc'

export type TaskbarMode = 'none' | 'normal' | 'indeterminate'

interface Job {
  /** 0–100. */
  progress: number
  /** Post-traitement (fusion, conversion) : durée inconnue. */
  processing: boolean
}

/**
 * Progression agrégée de tous les jobs actifs, pour la barre des tâches.
 *
 * POURQUOI limiter la fréquence : yt-dlp émet plusieurs lignes de progression
 * par seconde ET par téléchargement. Un appel système par ligne ne sert à rien
 * pour une barre de quelques dizaines de pixels.
 *
 * Sans import d'electron : l'effet réel est injecté (`apply`).
 */
export class TaskbarProgress {
  private readonly jobs = new Map<string, Job>()
  private timer: NodeJS.Timeout | null = null
  private dernier = ''

  constructor(
    private readonly apply: (fraction: number, mode: TaskbarMode) => void,
    private readonly intervalMs = 500
  ) {}

  onProgress(p: DownloadProgress): void {
    if (p.status !== 'downloading' && p.status !== 'processing') return
    const progress = Number.isFinite(p.progress) ? Math.max(0, Math.min(100, p.progress)) : 0
    this.jobs.set(p.id, { progress, processing: p.status === 'processing' })
    this.schedule()
  }

  onUpdated(item: DownloadItem): void {
    if (item.status === 'downloading' || item.status === 'processing') {
      // On garde la progression déjà connue : la ligne relue en base est en
      // retard d'une seconde sur les événements de progression.
      const connu = this.jobs.get(item.id)?.progress
      this.jobs.set(item.id, {
        progress: connu ?? item.progress ?? 0,
        processing: item.status === 'processing'
      })
    } else {
      this.jobs.delete(item.id)
    }
    this.schedule()
  }

  /** Ligne annulée ou supprimée (ces chemins n'émettent pas de mise à jour). */
  remove(id: string): void {
    if (this.jobs.delete(id)) this.schedule()
  }

  private schedule(): void {
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      this.flush()
    }, this.intervalMs)
  }

  private flush(): void {
    let fraction = -1
    let mode: TaskbarMode = 'none'
    if (this.jobs.size > 0) {
      let somme = 0
      let telechargement = false
      for (const j of this.jobs.values()) {
        somme += j.progress
        if (!j.processing) telechargement = true
      }
      fraction = somme / this.jobs.size / 100
      // Plus que du post-traitement : aucune estimation honnête n'est possible.
      mode = telechargement ? 'normal' : 'indeterminate'
    }
    const cle = `${mode}:${Math.round(fraction * 100)}`
    if (cle === this.dernier) return
    this.dernier = cle
    this.apply(fraction, mode)
  }

  /** Efface la barre immédiatement (arrêt de l'app). */
  reset(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.jobs.clear()
    this.dernier = ''
    this.apply(-1, 'none')
  }
}
