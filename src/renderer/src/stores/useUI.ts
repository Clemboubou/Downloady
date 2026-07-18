import { create } from 'zustand'

export type Screen = 'home' | 'files' | 'downloads' | 'browser' | 'settings'

interface UIState {
  screen: Screen
  setScreen: (s: Screen) => void
  dark: boolean
  toggleTheme: () => void
}

export const useUI = create<UIState>((set) => ({
  screen: 'home',
  setScreen: (screen) => set({ screen }),
  dark: true,
  toggleTheme: () => set((s) => ({ dark: !s.dark }))
}))
