import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'

/**
 * Infrastructure i18n. Français natif + anglais. Les autres langues du menu
 * retombent sur l'anglais tant que leur catalogue n'est pas fourni — ils se
 * génèrent mécaniquement (extraction i18next) comme dans l'app d'origine.
 */
export const LANGUAGES: { code: string; label: string }[] = [
  { code: 'fr', label: 'Français' },
  { code: 'en', label: 'English' },
  { code: 'es', label: 'Español' },
  { code: 'de', label: 'Deutsch' },
  { code: 'it', label: 'Italiano' },
  { code: 'pt', label: 'Português' },
  { code: 'nl', label: 'Nederlands' },
  { code: 'ru', label: 'Русский' },
  { code: 'ja', label: '日本語' },
  { code: 'ko', label: '한국어' },
  { code: 'zh', label: '中文' },
  { code: 'ar', label: 'العربية' },
  { code: 'hi', label: 'हिन्दी' },
  { code: 'id', label: 'Indonesia' },
  { code: 'tr', label: 'Türkçe' },
  { code: 'vi', label: 'Tiếng Việt' },
  { code: 'th', label: 'ไทย' },
  { code: 'fa', label: 'فارسی' },
  { code: 'ur', label: 'اردو' }
]

export const RTL_LANGS = new Set(['ar', 'fa', 'ur'])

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
