import { create } from 'zustand'
import { reportIpcError } from './useUI'
import type {
  DownloadItem,
  DownloadProgress,
  DownloadRequest,
  DownloadStatus
} from '../../../shared/ipc'

interface DownloadsState {
  items: DownloadItem[]
  initialized: boolean
  init: () => Promise<void>
  /** Relit la liste côté main (source de vérité) sans perdre les événements reçus entre-temps. */
  refresh: () => Promise<void>
  start: (req: DownloadRequest) => Promise<void>
  pause: (id: string) => Promise<void>
  resume: (id: string) => Promise<void>
  cancel: (id: string) => Promise<void>
  retry: (id: string) => Promise<void>
  remove: (id: string) => Promise<void>
  clearCompleted: () => Promise<void>
  pauseAll: () => Promise<void>
  resumeAll: () => Promise<void>
  retryFailed: () => Promise<void>
}

/** Toute action IPC passe par ici : aucun échec ne peut rester silencieux. */
function garde(action: string, appel: Promise<unknown>): Promise<void> {
  return appel.then(
    () => undefined,
    (e) => reportIpcError(action, e)
  )
}

/** Comme `garde`, mais dit si l'appel a réussi (pour annuler une mise à jour optimiste). */
function tente(action: string, appel: Promise<unknown>): Promise<boolean> {
  return appel.then(
    () => true,
    (e) => {
      reportIpcError(action, e)
      return false
    }
  )
}

/** États où un job occupe encore la file (ni terminé, ni en échec). */
export function isActiveStatus(status: DownloadStatus): boolean {
  return (
    status === 'pending' ||
    status === 'downloading' ||
    status === 'paused' ||
    status === 'processing'
  )
}

/**
 * Cadence d'application des événements de progression.
 *
 * POURQUOI : yt-dlp émet plusieurs lignes de progression par seconde ET par
 * téléchargement. Appliquées une à une, chacune recréait le tableau `items` et
 * réveillait tous les abonnés (barre latérale, Mes fichiers, cette liste). On
 * ne garde que la dernière valeur par ligne et on applique le lot en une fois.
 */
const PROGRESS_FLUSH_MS = 150

/** Dernière progression reçue par ligne, en attente d'application. */
const progressBuffer = new Map<string, DownloadProgress>()
let flushTimer: ReturnType<typeof setTimeout> | null = null

/**
 * Lignes retirées localement (annulation, nettoyage).
 *
 * POURQUOI : l'annulation côté main attend la mort du process (jusqu'à 5 s) ;
 * un événement `updated` tardif pendant ce délai faisait réapparaître la ligne
 * que l'utilisateur venait de supprimer. Les identifiants sont des UUID jamais
 * réutilisés : on peut les garder jusqu'à la fermeture.
 */
const tombstones = new Set<string>()

/** Synchronisations en cours : chacune note les lignes touchées par un événement pendant son attente. */
const syncTrackers = new Set<Set<string>>()

function markTouched(id: string): void {
  for (const tracker of syncTrackers) tracker.add(id)
}

function sameItem(a: DownloadItem, b: DownloadItem): boolean {
  const ka = Object.keys(a) as (keyof DownloadItem)[]
  return ka.length === Object.keys(b).length && ka.every((k) => a[k] === b[k])
}

let initPromise: Promise<void> | null = null
let unsubscribers: (() => void)[] = []

function unsubscribeAll(): void {
  for (const off of unsubscribers) off()
  unsubscribers = []
  if (flushTimer !== null) clearTimeout(flushTimer)
  flushTimer = null
  progressBuffer.clear()
}

export const useDownloads = create<DownloadsState>((set, get) => {
  /** Applique en un seul `set` toutes les progressions accumulées. */
  const flushProgress = (): void => {
    flushTimer = null
    if (progressBuffer.size === 0) return
    const batch = new Map(progressBuffer)
    progressBuffer.clear()
    set((s) => {
      let next: DownloadItem[] | null = null
      for (let idx = 0; idx < s.items.length && batch.size > 0; idx++) {
        const cur = s.items[idx]
        const p = batch.get(cur.id)
        if (!p) continue
        batch.delete(cur.id)
        // Un process tué (pause, échec) peut encore cracher une ligne de
        // progression : sans ce filtre la ligne repassait « en cours » à l'écran
        // alors qu'elle est en pause dans la base.
        if (cur.status !== 'pending' && cur.status !== 'downloading' && cur.status !== 'processing')
          continue
        next ??= s.items.slice()
        // Les autres lignes gardent leur identité : seules celles qui bougent
        // sont re-rendues (React.memo côté écran).
        next[idx] = {
          ...cur,
          status: p.status,
          progress: p.progress,
          downloadedBytes: p.downloadedBytes,
          totalBytes: p.totalBytes,
          speed: p.speed,
          eta: p.eta
        }
      }
      return next ? { items: next } : s
    })
  }

  const onUpdated = (raw: unknown): void => {
    const item = raw as DownloadItem
    if (tombstones.has(item.id)) return
    // L'état complet envoyé par le main est plus récent que toute progression
    // encore en attente pour cette ligne.
    progressBuffer.delete(item.id)
    markTouched(item.id)
    set((s) => {
      const idx = s.items.findIndex((i) => i.id === item.id)
      if (idx === -1) return { items: [item, ...s.items] }
      const prev = s.items[idx]
      const next = s.items.slice()
      // La base n'enregistre la progression qu'une fois par seconde : à la mise
      // en pause, l'état relu est un peu en retard et la barre reculait.
      next[idx] =
        item.status === 'paused' && prev.progress > item.progress
          ? {
              ...item,
              progress: prev.progress,
              downloadedBytes: prev.downloadedBytes,
              totalBytes: prev.totalBytes
            }
          : item
      return { items: next }
    })
  }

  const onProgress = (raw: unknown): void => {
    const p = raw as DownloadProgress
    if (tombstones.has(p.id)) return
    markTouched(p.id)
    progressBuffer.set(p.id, p)
    if (flushTimer === null) flushTimer = setTimeout(flushProgress, PROGRESS_FLUSH_MS)
  }

  /**
   * Remplace la liste par celle du main, en conservant la version locale des
   * lignes qu'un événement a modifiées PENDANT l'appel (elle est plus récente
   * que la réponse).
   */
  const syncFromMain = async (): Promise<void> => {
    const touched = new Set<string>()
    syncTrackers.add(touched)
    let list: DownloadItem[]
    try {
      list = await window.downloady.downloads.list()
    } finally {
      syncTrackers.delete(touched)
    }
    set((s) => {
      const local = new Map(s.items.map((i) => [i.id, i]))
      const known = new Set<string>()
      const merged: DownloadItem[] = []
      for (const item of list) {
        known.add(item.id)
        if (tombstones.has(item.id)) continue
        const mine = local.get(item.id)
        // On garde l'objet local s'il est plus récent (événement reçu pendant
        // l'appel, ou progression en avance sur la base qui n'écrit qu'une fois
        // par seconde) ou strictement identique (pas de re-rendu inutile).
        const garder =
          mine !== undefined &&
          (touched.has(item.id) ||
            (mine.status === item.status && mine.progress > item.progress) ||
            sameItem(mine, item))
        merged.push(garder ? mine : item)
      }
      // Lignes créées pendant l'appel et absentes de la réponse.
      const nouvelles = s.items.filter((i) => touched.has(i.id) && !known.has(i.id))
      return { items: [...nouvelles, ...merged], initialized: true }
    })
  }

  /** Retire des lignes tout de suite ; si le main refuse, on se recale sur lui. */
  const removeOptimistic = async (
    ids: string[],
    action: string,
    appel: () => Promise<unknown>
  ): Promise<void> => {
    if (ids.length === 0) return
    const gone = new Set(ids)
    for (const id of ids) {
      tombstones.add(id)
      progressBuffer.delete(id)
    }
    set((s) => ({ items: s.items.filter((i) => !gone.has(i.id)) }))
    if (await tente(action, appel())) return
    // Échec : la ligne existe toujours côté main, la faire disparaître de
    // l'écran laisserait un téléchargement fantôme impossible à piloter.
    for (const id of ids) tombstones.delete(id)
    await get().refresh()
  }

  /** Action globale : le main ne garantit pas un événement par ligne, on relit la liste. */
  const bulk = async (action: string, appel: () => Promise<unknown>): Promise<void> => {
    if (await tente(action, appel())) await get().refresh()
  }

  return {
    items: [],
    initialized: false,

    init: () => {
      // Promesse partagée : en StrictMode l'effet d'App s'exécute deux fois, et
      // le drapeau `initialized` (posé après l'await) laissait passer les deux
      // appels — donc deux jeux d'écouteurs, chaque événement traité en double.
      initPromise ??= (async () => {
        // Écouteurs AVANT la lecture : aucun événement perdu pendant l'appel.
        unsubscribers = [
          window.downloady.events.onDownloadUpdated(onUpdated),
          window.downloady.events.onDownloadProgress(onProgress)
        ]
        try {
          await syncFromMain()
        } catch (e) {
          unsubscribeAll()
          initPromise = null
          reportIpcError('Chargement des téléchargements impossible', e)
        }
      })()
      return initPromise
    },

    refresh: async () => {
      // Avant `init`, pas d'écouteurs : une liste figée serait trompeuse.
      if (!initPromise) return get().init()
      await initPromise
      try {
        await syncFromMain()
      } catch (e) {
        reportIpcError('Actualisation impossible', e)
      }
    },

    start: async (req) => {
      // Le démarrage remonte son erreur à l'appelant (l'accueil l'affiche en place).
      await window.downloady.downloads.start(req)
    },
    pause: (id) => garde('Mise en pause impossible', window.downloady.downloads.pause(id)),
    resume: (id) => garde('Reprise impossible', window.downloady.downloads.resume(id)),
    cancel: (id) =>
      removeOptimistic([id], 'Annulation impossible', () => window.downloady.downloads.cancel(id)),
    retry: (id) => garde('Nouvelle tentative impossible', window.downloady.downloads.retry(id)),
    remove: (id) =>
      removeOptimistic([id], 'Suppression impossible', () => window.downloady.downloads.remove(id)),
    clearCompleted: () =>
      removeOptimistic(
        get()
          .items.filter((i) => i.status === 'completed')
          .map((i) => i.id),
        'Nettoyage impossible',
        () => window.downloady.downloads.clearCompleted()
      ),
    pauseAll: () => bulk('Mise en pause impossible', () => window.downloady.downloads.pauseAll()),
    resumeAll: () => bulk('Reprise impossible', () => window.downloady.downloads.resumeAll()),
    retryFailed: () =>
      bulk('Nouvelle tentative impossible', () => window.downloady.downloads.retryFailed())
  }
})

// Rechargement à chaud (dev) : sans ce nettoyage, chaque sauvegarde du fichier
// empilait un nouveau jeu d'écouteurs IPC sur l'ancien.
if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    unsubscribeAll()
    initPromise = null
  })
}

// ── Sélecteurs ──────────────────────────────────────────────────────────────

let indexedItems: DownloadItem[] | null = null
let index = new Map<string, DownloadItem>()

/**
 * Sélecteur d'une ligne par identifiant, en O(1).
 *
 * POURQUOI un index mémorisé sur l'identité du tableau : chaque ligne affichée
 * s'abonne à SA donnée ; un `find` par ligne et par mise à jour coûterait
 * O(n²) sur un historique de plusieurs centaines d'entrées.
 */
export function selectItem(id: string): (s: DownloadsState) => DownloadItem | undefined {
  return (s) => {
    if (s.items !== indexedItems) {
      indexedItems = s.items
      index = new Map(s.items.map((i) => [i.id, i]))
    }
    return index.get(id)
  }
}
