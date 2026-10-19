/**
 * Thème clair / sombre / système.
 *
 * POURQUOI un cache local : le réglage `theme` vit dans le process main et
 * n'arrive qu'après un aller-retour IPC. En attendant, la fenêtre s'affichait
 * dans le thème par défaut puis basculait (scintillement). On mémorise donc le
 * dernier choix connu et on l'applique AVANT le premier rendu React.
 */
export type ThemePref = 'system' | 'light' | 'dark'

const CACHE_KEY = 'downloady.theme'
const SYSTEM_DARK = '(prefers-color-scheme: dark)'

function isThemePref(v: unknown): v is ThemePref {
  return v === 'system' || v === 'light' || v === 'dark'
}

/** Dernier réglage connu ; « dark » (valeur par défaut des réglages) à défaut. */
export function cachedThemePref(): ThemePref {
  try {
    const v = localStorage.getItem(CACHE_KEY)
    return isThemePref(v) ? v : 'dark'
  } catch {
    return 'dark'
  }
}

export function cacheThemePref(pref: ThemePref): void {
  try {
    localStorage.setItem(CACHE_KEY, pref)
  } catch {
    // Stockage indisponible : on perd seulement l'anti-scintillement.
  }
}

/** Requête média de l'OS, pour s'abonner à ses changements en mode « système ». */
export function systemDarkQuery(): MediaQueryList {
  return window.matchMedia(SYSTEM_DARK)
}

export function resolveDark(pref: ThemePref): boolean {
  return pref === 'dark' || (pref === 'system' && systemDarkQuery().matches)
}

/** Pose (ou retire) la classe `.dark` qui pilote tous les jetons de couleur. */
export function applyDarkClass(dark: boolean): void {
  document.documentElement.classList.toggle('dark', dark)
}

/** Ordre du bouton de thème du rail : chaque clic passe au suivant. */
export function nextThemePref(pref: ThemePref): ThemePref {
  return pref === 'system' ? 'light' : pref === 'light' ? 'dark' : 'system'
}

/** Thème à afficher au tout premier rendu (appelé une fois, avant React). */
export function initialDark(): boolean {
  const dark = resolveDark(cachedThemePref())
  applyDarkClass(dark)
  return dark
}
