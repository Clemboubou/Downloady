import { app } from 'electron'
import { isAbsolute, join } from 'path'
import { readFileSync, renameSync, writeFileSync } from 'fs'
import { DEFAULT_SETTINGS, type SettingsData } from '../../shared/ipc'
import type { Logger } from './Logger'

/** Valeurs acceptées pour les réglages fermés (le renderer ne propose que celles-là). */
const ENUMS = {
  ytdlpChannel: ['stable', 'nightly'],
  cookiesFromBrowser: ['', 'firefox', 'chrome', 'edge', 'brave', 'chromium', 'opera', 'vivaldi'],
  mediaProfile: ['compatible', 'max'],
  audioFormat: ['mp3', 'm4a'],
  videoContainer: ['mp4', 'mkv'],
  theme: ['system', 'light', 'dark'],
  language: ['fr', 'en']
} as const

/** Schémas de proxy que yt-dlp sait consommer. */
const PROXY_RE = /^(https?|socks4a?|socks5h?):\/\/[^\s]+$/i

/** Un segment « .. » sortirait du dossier de sortie choisi par l'utilisateur. */
function contientRemontee(p: string): boolean {
  return p.split(/[\\/]+/).some((seg) => seg === '..')
}

/**
 * Réglages persistés dans userData/settings.json.
 * Simple, synchrone, sans dépendance (évite les soucis ESM d'electron-store).
 */
export class Settings {
  private readonly path = join(app.getPath('userData'), 'settings.json')
  private data: SettingsData

  constructor(private readonly logger?: Logger) {
    this.data = this.load()
  }

  private load(): SettingsData {
    let brut: string
    try {
      brut = readFileSync(this.path, 'utf-8')
    } catch {
      return { ...DEFAULT_SETTINGS } // premier lancement : fichier absent
    }
    try {
      return this.normalize({ ...DEFAULT_SETTINGS, ...JSON.parse(brut) })
    } catch (e) {
      // V6 : un JSON illisible (écriture interrompue par un crash) était avalé
      // en silence, puis le premier set() écrasait définitivement les réglages.
      // On met le fichier de côté pour qu'il reste récupérable, et on le dit.
      const sauvegarde = `${this.path}.corrupt`
      try {
        renameSync(this.path, sauvegarde)
        this.logger?.error(
          'réglages',
          `settings.json illisible (${e instanceof Error ? e.message : String(e)}) — ` +
            `conservé sous ${sauvegarde}, retour aux valeurs par défaut`
        )
      } catch (err) {
        this.logger?.error(
          'réglages',
          `settings.json illisible et non renommable : ${err instanceof Error ? err.message : String(err)}`
        )
      }
      return { ...DEFAULT_SETTINGS }
    }
  }

  private normalize(s: SettingsData): SettingsData {
    const clamp = (n: number, lo: number, hi: number, def: number): number =>
      Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : def
    return {
      ...s,
      concurrency: clamp(s.concurrency, 1, 10, 3),
      concurrentFragments: clamp(s.concurrentFragments, 1, 16, 4),
      autoRetryIntervalSec: clamp(s.autoRetryIntervalSec, 5, 3600, 30),
      autoRetryMaxAttempts: clamp(s.autoRetryMaxAttempts, 1, 20, 3),
      filenameTemplate: s.filenameTemplate?.trim() || DEFAULT_SETTINGS.filenameTemplate,
      // Ces trois clés pilotent directement les arguments yt-dlp/ffmpeg : une
      // valeur inconnue (settings.json édité à la main) produirait un fichier
      // illisible. On retombe donc sur le défaut « compatible montage ».
      mediaProfile: s.mediaProfile === 'max' ? 'max' : 'compatible',
      audioFormat: s.audioFormat === 'm4a' ? 'm4a' : 'mp3',
      videoContainer: s.videoContainer === 'mkv' ? 'mkv' : 'mp4'
    }
  }

  /**
   * Filtre un patch venu du renderer, clé par clé (V2).
   *
   * POURQUOI : `set()` acceptait n'importe quel objet. Or `downloadDir` et
   * `filenameTemplate` sont concaténés dans le `-o` de yt-dlp et `proxy` part
   * en argument de processus : une clé inconnue, un type inattendu ou un chemin
   * remontant suffisaient à écrire hors du dossier de sortie. Toute valeur non
   * conforme est ignorée (les réglages existants restent en place) et tracée.
   */
  private sanitize(patch: unknown): Partial<SettingsData> {
    const out: Partial<SettingsData> = {}
    if (!patch || typeof patch !== 'object') return out
    const src = patch as Record<string, unknown>

    const refuser = (cle: string, valeur: unknown): void =>
      this.logger?.warn('réglages', `valeur refusée pour « ${cle} » : ${JSON.stringify(valeur)}`)

    const nombre = (cle: 'concurrency' | 'concurrentFragments' | 'autoRetryIntervalSec' | 'autoRetryMaxAttempts'): void => {
      if (!(cle in src)) return
      const v = src[cle]
      // Les bornes sont appliquées par normalize() : ici on garantit le type.
      if (typeof v === 'number' && Number.isFinite(v)) out[cle] = v
      else refuser(cle, v)
    }

    const booleen = (cle: 'autoUpdateYtdlp' | 'autoRetryEnabled' | 'youtubeClientFallback'): void => {
      if (!(cle in src)) return
      const v = src[cle]
      if (typeof v === 'boolean') out[cle] = v
      else refuser(cle, v)
    }

    const enumeration = <K extends keyof typeof ENUMS>(cle: K): void => {
      if (!(cle in src)) return
      const v = src[cle]
      if (typeof v === 'string' && (ENUMS[cle] as readonly string[]).includes(v)) {
        // Le test d'appartenance ci-dessus garantit le type littéral attendu.
        out[cle] = v as SettingsData[K]
      } else refuser(cle, v)
    }

    if ('downloadDir' in src) {
      const v = src.downloadDir
      if (v === null || v === '') out.downloadDir = null
      else if (typeof v === 'string' && isAbsolute(v) && !contientRemontee(v)) out.downloadDir = v
      else refuser('downloadDir', v)
    }

    if ('filenameTemplate' in src) {
      const v = src.filenameTemplate
      // %(ext)s est obligatoire : sans lui yt-dlp écrit un fichier sans
      // extension, que ni l'explorateur ni ffprobe ne savent ouvrir. Le
      // template est un SUFFIXE : il ne doit ni être absolu ni remonter.
      if (typeof v === 'string' && v.includes('%(ext)s') && !isAbsolute(v) && !contientRemontee(v)) {
        out.filenameTemplate = v
      } else refuser('filenameTemplate', v)
    }

    if ('proxy' in src) {
      const v = src.proxy
      if (typeof v === 'string' && (v.trim() === '' || PROXY_RE.test(v.trim()))) {
        out.proxy = v.trim()
      } else refuser('proxy', v)
    }

    nombre('concurrency')
    nombre('concurrentFragments')
    nombre('autoRetryIntervalSec')
    nombre('autoRetryMaxAttempts')
    booleen('autoUpdateYtdlp')
    booleen('autoRetryEnabled')
    booleen('youtubeClientFallback')
    enumeration('ytdlpChannel')
    enumeration('cookiesFromBrowser')
    enumeration('mediaProfile')
    enumeration('audioFormat')
    enumeration('videoContainer')
    enumeration('theme')
    enumeration('language')

    return out
  }

  /**
   * Écriture atomique : fichier temporaire puis renommage.
   *
   * POURQUOI (V6) : un writeFileSync en place laisse un JSON tronqué si l'app
   * meurt en pleine écriture. Le rename est atomique sur NTFS comme sur ext4 :
   * settings.json est soit l'ancien contenu, soit le nouveau, jamais un mélange.
   */
  private persist(): void {
    const tmp = `${this.path}.tmp`
    try {
      writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf-8')
      renameSync(tmp, this.path)
    } catch (e) {
      this.logger?.error(
        'réglages',
        `enregistrement impossible (${this.path}) : ${e instanceof Error ? e.message : String(e)}`
      )
    }
  }

  getAll(): SettingsData {
    return { ...this.data }
  }

  get<K extends keyof SettingsData>(key: K): SettingsData[K] {
    return this.data[key]
  }

  set(patch: Partial<SettingsData>): SettingsData {
    this.data = this.normalize({ ...this.data, ...this.sanitize(patch) })
    this.persist()
    return this.getAll()
  }
}
