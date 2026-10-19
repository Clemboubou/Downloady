import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import common from '../locales/common'
import home from '../locales/home'
import bulk from '../locales/bulk'
import downloads from '../locales/downloads'
import files from '../locales/files'
import settings from '../locales/settings'
import setup from '../locales/setup'

/**
 * Infrastructure i18n. Français (natif) et anglais uniquement.
 *
 * Un espace de noms par écran (`useTranslation('home')`), chacun dans son
 * fichier `locales/<nom>.ts` ; `translation` (défaut) ne porte que la navigation.
 */
export const LANGUAGES: { code: string; label: string }[] = [
  { code: 'fr', label: 'Français' },
  { code: 'en', label: 'English' }
]

export const RTL_LANGS = new Set<string>()

const NAMESPACES = { common, home, bulk, downloads, files, settings, setup }

const resources = {
  fr: {
    translation: {
      nav_home: 'Accueil',
      nav_files: 'Mes fichiers',
      nav_downloads: 'Téléchargements',
      nav_settings: 'Paramètres'
    } as Record<string, string>
  },
  en: {
    translation: {
      nav_home: 'Home',
      nav_files: 'My Files',
      nav_downloads: 'Downloads',
      nav_settings: 'Settings'
    } as Record<string, string>
  }
} as Record<'fr' | 'en', Record<string, Record<string, string>>>

for (const [ns, textes] of Object.entries(NAMESPACES)) {
  resources.fr[ns] = textes.fr
  resources.en[ns] = textes.en
}

i18n.use(initReactI18next).init({
  resources,
  lng: 'fr',
  fallbackLng: 'fr',
  interpolation: { escapeValue: false }
})

export function applyLanguage(code: string): void {
  i18n.changeLanguage(code)
  document.documentElement.lang = code
  document.documentElement.dir = RTL_LANGS.has(code) ? 'rtl' : 'ltr'
}

export default i18n
