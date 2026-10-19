import { create } from 'zustand'
import { DEFAULT_SETTINGS, type SettingsData } from '../../../shared/ipc'
import { applyLanguage } from '../lib/i18n'
import { useUI } from './useUI'

interface SettingsState {
  data: SettingsData | null
  load: () => Promise<void>
  /** Renvoie les réglages tels que le process main les a acceptés (V2 : il valide et peut refuser). */
  update: (patch: Partial<SettingsData>) => Promise<SettingsData>
  /** Remet TOUS les réglages à leur valeur d'usine (dossier de sortie compris). */
  reset: () => Promise<SettingsData>
}

const systemDark = (): MediaQueryList => window.matchMedia('(prefers-color-scheme: dark)')

/**
 * Applique un thème en passant par `useUI.dark`, seule source de vérité de la
 * classe `.dark` (voir l'effet dans App.tsx).
 *
 * POURQUOI : l'écran des réglages basculait la classe directement sur <html>.
 * `useUI.dark` restait alors sur l'ancienne valeur : l'icône soleil/lune du rail
 * mentait et le clic suivant sur ce bouton ne changeait rien à l'écran.
 */
export function applyTheme(theme: SettingsData['theme']): void {
  const wantDark = theme === 'dark' || (theme === 'system' && systemDark().matches)
  const ui = useUI.getState()
  if (ui.dark !== wantDark) ui.toggleTheme()
}

export const useSettings = create<SettingsState>((set, get) => ({
  data: null,
  load: async () => {
    const data = await window.downloady.settings.get()
    set({ data })
  },
  update: async (patch) => {
    const data = await window.downloady.settings.set(patch)
    set({ data })
    // Effet immédiat, et d'après la valeur RETENUE par le main (il peut refuser).
    // Seulement pour les clés du patch : au démarrage, c'est App.tsx qui applique
    // thème et langue après load(), on ne lui marche pas dessus.
    if ('theme' in patch) applyTheme(data.theme)
    if ('language' in patch) applyLanguage(data.language)
    return data
  },
  reset: () => get().update({ ...DEFAULT_SETTINGS })
}))

// Thème « système » : suit le basculement clair/sombre de Windows pendant que
// l'app tourne, au lieu de rester figé sur l'état constaté au démarrage.
systemDark().addEventListener('change', () => {
  if (useSettings.getState().data?.theme === 'system') applyTheme('system')
})
