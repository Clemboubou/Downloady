import { create } from 'zustand'
import type { SettingsData } from '../../../shared/ipc'

interface SettingsState {
  data: SettingsData | null
  load: () => Promise<void>
  /** Renvoie les réglages tels que le process main les a acceptés (V2 : il valide et peut refuser). */
  update: (patch: Partial<SettingsData>) => Promise<SettingsData>
}

export const useSettings = create<SettingsState>((set) => ({
  data: null,
  load: async () => {
    const data = await window.downloady.settings.get()
    set({ data })
  },
  update: async (patch) => {
    const data = await window.downloady.settings.set(patch)
    set({ data })
    return data
  }
}))
