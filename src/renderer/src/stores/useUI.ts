import { create } from 'zustand'
import { ipcErrorMessage } from '@lib/utils'

export type Screen = 'home' | 'files' | 'downloads' | 'browser' | 'settings'

interface UIState {
  screen: Screen
  setScreen: (s: Screen) => void
  dark: boolean
  toggleTheme: () => void
  /** URL injectée par un deep-link, à extraire sur l'accueil. */
  pendingExtractUrl: string | null
  setPendingExtractUrl: (url: string | null) => void
  /** Dernière erreur d'action à afficher (bandeau global). */
  notice: string | null
  setNotice: (message: string | null) => void
}

export const useUI = create<UIState>((set) => ({
  screen: 'home',
  setScreen: (screen) => set({ screen }),
  dark: true,
  toggleTheme: () => set((s) => ({ dark: !s.dark })),
  pendingExtractUrl: null,
  setPendingExtractUrl: (pendingExtractUrl) => set({ pendingExtractUrl }),
  notice: null,
  setNotice: (notice) => set({ notice })
}))

/**
 * Point unique de remontée des échecs d'action (pause, annulation, découpe…).
 *
 * POURQUOI : ces appels IPC étaient lancés sans await ni catch — une exception
 * du process main devenait une unhandled rejection silencieuse : l'utilisateur
 * cliquait et il ne se passait rien, sans le moindre message.
 */
export function reportIpcError(action: string, e: unknown): void {
  useUI.getState().setNotice(`${action} : ${ipcErrorMessage(e)}`)
}

/**
 * Ouvre un fichier dans l'application associée.
 * shell.openPath ne LÈVE pas : il renvoie un message d'erreur (chemin trop
 * long, fichier absent). Sans ce test, le bouton « Ouvrir » ne faisait rien.
 */
export function openFilePath(path: string): void {
  window.downloady.system.openPath(path).then(
    (erreur) => {
      if (erreur) useUI.getState().setNotice(`Ouverture impossible : ${erreur}`)
    },
    (e) => reportIpcError('Ouverture impossible', e)
  )
}

/** Révèle le fichier dans l'explorateur. */
export function showFilePath(path: string): void {
  window.downloady.system
    .showInFolder(path)
    .catch((e) => reportIpcError('Affichage du dossier impossible', e))
}
