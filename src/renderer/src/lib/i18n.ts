import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'

/**
 * Infrastructure i18n. Français (natif) et anglais uniquement.
 */
export const LANGUAGES: { code: string; label: string }[] = [
  { code: 'fr', label: 'Français' },
  { code: 'en', label: 'English' }
]

export const RTL_LANGS = new Set<string>()

const resources = {
  fr: {
    translation: {
      nav_home: 'Accueil',
      nav_files: 'Mes fichiers',
      nav_downloads: 'Téléchargements',
      nav_browser: 'Navigateur',
      nav_settings: 'Paramètres'
    }
  },
  en: {
    translation: {
      nav_home: 'Home',
      nav_files: 'My Files',
      nav_downloads: 'Downloads',
      nav_browser: 'Browser',
      nav_settings: 'Settings'
    }
  }
}

i18n.use(initReactI18next).init({
  resources,
  lng: 'fr',
  fallbackLng: 'en',
  interpolation: { escapeValue: false }
})

export function applyLanguage(code: string): void {
  i18n.changeLanguage(code)
  document.documentElement.lang = code
  document.documentElement.dir = RTL_LANGS.has(code) ? 'rtl' : 'ltr'
}

export default i18n
