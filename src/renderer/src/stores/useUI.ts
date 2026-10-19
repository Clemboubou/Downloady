import { create } from 'zustand'
import { ipcErrorMessage } from '@lib/utils'
import { initialDark } from '@lib/theme'
import i18n from '@lib/i18n'

export type Screen = 'home' | 'files' | 'downloads' | 'settings'

interface UIState {
  screen: Screen
  setScreen: (s: Screen) => void
  dark: boolean
  toggleTheme: () => void
  /** Fixe le thème affiché (dérivé du réglage `theme` et de l'OS par App). */
  setDark: (dark: boolean) => void
  /** URL injectée par un deep-link, à extraire sur l'accueil. */
  pendingExtractUrl: string | null
  setPendingExtractUrl: (url: string | null) => void
  /** Dernière erreur d'action à afficher (bandeau global). */
  notice: string | null
  setNotice: (message: string | null) => void
  /** Toasts empilés (succès, info, erreur). */
  toasts: Toast[]
  notify: (message: string, kind?: ToastKind) => void
  dismissToast: (id: number) => void
}

export type ToastKind = 'success' | 'info' | 'error'

export interface Toast {
  id: number
  kind: ToastKind
  message: string
}

let nextToastId = 1

/** Au-delà, la pile masquerait l'écran : les plus anciens cèdent la place. */
const MAX_TOASTS = 4

export const useUI = create<UIState>((set) => ({
  screen: 'home',
  setScreen: (screen) => set({ screen }),
  // Thème mémorisé appliqué dès la création du store : pas de flash au démarrage.
  dark: initialDark(),
  toggleTheme: () => set((s) => ({ dark: !s.dark })),
  setDark: (dark) => set((s) => (s.dark === dark ? s : { dark })),
  pendingExtractUrl: null,
  setPendingExtractUrl: (pendingExtractUrl) => set({ pendingExtractUrl }),
  notice: null,
  setNotice: (notice) => set({ notice }),
  toasts: [],
  notify: (message, kind = 'info') =>
    set((s) => ({
      toasts: [
        // Un message identique déjà affiché est remplacé (son délai repart) :
        // dix clics d'affilée ne doivent pas empiler dix fois le même toast.
        ...s.toasts.filter((t) => t.message !== message || t.kind !== kind),
        { id: nextToastId++, kind, message }
      ].slice(-MAX_TOASTS)
    })),
  dismissToast: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }))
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
  const action = i18n.t('common:open_failed')
  window.downloady.system.openPath(path).then(
    (erreur) => {
      if (erreur) useUI.getState().setNotice(`${action} : ${erreur}`)
    },
    (e) => reportIpcError(action, e)
  )
}

/** Révèle le fichier dans l'explorateur. */
export function showFilePath(path: string): void {
  window.downloady.system
    .showInFolder(path)
    .catch((e) => reportIpcError(i18n.t('common:show_folder_failed'), e))
}
