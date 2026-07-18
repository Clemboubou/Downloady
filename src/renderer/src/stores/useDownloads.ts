import { create } from 'zustand'
import type { DownloadItem, DownloadProgress, DownloadRequest } from '../../../shared/ipc'

interface DownloadsState {
  items: DownloadItem[]
  initialized: boolean
  init: () => Promise<void>
  start: (req: DownloadRequest) => Promise<void>
  pause: (id: string) => void
  resume: (id: string) => void
  cancel: (id: string) => void
  retry: (id: string) => void
  remove: (id: string) => void
  clearCompleted: () => void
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
    await window.downloady.downloads.start(req)
  },
  pause: (id) => {
    window.downloady.downloads.pause(id)
  },
  resume: (id) => {
    window.downloady.downloads.resume(id)
  },
  cancel: (id) => {
    window.downloady.downloads.cancel(id)
    set((s) => ({ items: s.items.filter((i) => i.id !== id) }))
  },
  retry: (id) => {
    window.downloady.downloads.retry(id)
  },
  remove: (id) => {
    window.downloady.downloads.remove(id)
    set((s) => ({ items: s.items.filter((i) => i.id !== id) }))
  },
  clearCompleted: () => {
    window.downloady.downloads.clearCompleted()
    set((s) => ({ items: s.items.filter((i) => i.status !== 'completed') }))
  }
}))
