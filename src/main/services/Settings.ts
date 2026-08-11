import { app } from 'electron'
import { join } from 'path'
import { readFileSync, writeFileSync } from 'fs'
import { DEFAULT_SETTINGS, type SettingsData } from '../../shared/ipc'

/**
 * Réglages persistés dans userData/settings.json.
 * Simple, synchrone, sans dépendance (évite les soucis ESM d'electron-store).
 */
export class Settings {
  private readonly path = join(app.getPath('userData'), 'settings.json')
  private data: SettingsData

  constructor() {
    this.data = this.load()
  }

  private load(): SettingsData {
    try {
      const raw = JSON.parse(readFileSync(this.path, 'utf-8'))
      return this.normalize({ ...DEFAULT_SETTINGS, ...raw })
    } catch {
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

  private persist(): void {
    try {
      writeFileSync(this.path, JSON.stringify(this.data, null, 2), 'utf-8')
    } catch {
      /* disque en lecture seule — ignore */
    }
  }

  getAll(): SettingsData {
    return { ...this.data }
  }

  get<K extends keyof SettingsData>(key: K): SettingsData[K] {
    return this.data[key]
  }

  set(patch: Partial<SettingsData>): SettingsData {
    this.data = this.normalize({ ...this.data, ...patch })
    this.persist()
    return this.getAll()
  }
}
