import { create } from 'zustand'
import { reportIpcError } from './useUI'
import type { DownloadItem, DownloadProgress, DownloadRequest } from '../../../shared/ipc'

interface DownloadsState {
  items: DownloadItem[]
  initialized: boolean
  init: () => Promise<void>
  start: (req: DownloadRequest) => Promise<void>
  pause: (id: string) => Promise<void>
  resume: (id: string) => Promise<void>
  cancel: (id: string) => Promise<void>
  retry: (id: string) => Promise<void>
  remove: (id: string) => Promise<void>
  clearCompleted: () => Promise<void>
}

/** Toute action IPC passe par ici : aucun échec ne peut rester silencieux. */
function garde(action: string, appel: Promise<unknown>): Promise<void> {
  return appel.then(
    () => undefined,
    (e) => reportIpcError(action, e)
  )
}

export const useDownloads = create<DownloadsState>((set, get) => ({
  items: [],
  initialized: false,

  init: async () => {
    if (get().initialized) return
    const items = await window.downloady.downloads.list()
    set({ items, initialized: true })

    window.downloady.events.onDownloadUpdated((raw) => {
      const item = raw as DownloadItem
      set((s) => {
        const idx = s.items.findIndex((i) => i.id === item.id)
        if (idx === -1) return { items: [item, ...s.items] }
        const next = s.items.slice()
        next[idx] = item
        return { items: next }
      })
    })

    window.downloady.events.onDownloadProgress((raw) => {
      const p = raw as DownloadProgress
      set((s) => {
        const idx = s.items.findIndex((i) => i.id === p.id)
        if (idx === -1) return s
        const next = s.items.slice()
        next[idx] = {
          ...next[idx],
          status: p.status,
          progress: p.progress,
          downloadedBytes: p.downloadedBytes,
          totalBytes: p.totalBytes,
          speed: p.speed,
          eta: p.eta
        }
        return { items: next }
      })
    })
  },

  start: async (req) => {
    // Le démarrage remonte son erreur à l'appelant (l'accueil l'affiche en place).
    await window.downloady.downloads.start(req)
  },
  pause: (id) => garde('Mise en pause impossible', window.downloady.downloads.pause(id)),
  resume: (id) => garde('Reprise impossible', window.downloady.downloads.resume(id)),
  cancel: (id) => {
    set((s) => ({ items: s.items.filter((i) => i.id !== id) }))
    return garde('Annulation impossible', window.downloady.downloads.cancel(id))
  },
  retry: (id) => garde('Nouvelle tentative impossible', window.downloady.downloads.retry(id)),
  remove: (id) => {
    set((s) => ({ items: s.items.filter((i) => i.id !== id) }))
    return garde('Suppression impossible', window.downloady.downloads.remove(id))
  },
  clearCompleted: () => {
    set((s) => ({ items: s.items.filter((i) => i.status !== 'completed') }))
    return garde('Nettoyage impossible', window.downloady.downloads.clearCompleted())
  }
}))
