import { app } from 'electron'
import { autoUpdater } from 'electron-updater'
import { is } from '@electron-toolkit/utils'
import type { Logger } from './Logger'
import type { UpdateState } from '../../shared/ipc'

/**
 * Compare deux versions sémantiques (« 1.10.0 » > « 1.9.3 »).
 * Renvoie true si `candidate` est strictement plus récente que `courante`.
 */
function estPlusRecente(candidate: string, courante: string): boolean {
  const nums = (v: string): number[] =>
    v
      .split('-')[0] // ignore le pré-release (« 1.2.0-beta.1 »)
      .split('.')
      .map((n) => Number(n) || 0)
  const a = nums(candidate)
  const b = nums(courante)
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const da = a[i] ?? 0
    const db = b[i] ?? 0
    if (da !== db) return da > db
  }
  return false
}

/**
 * Mises à jour applicatives via electron-updater. No-op en dev ou sans feed
 * configuré (app-update.yml). Les événements sont poussés au renderer.
 */
export class Updater {
  private wired = false

  constructor(
    private readonly emit: (s: UpdateState) => void,
    private readonly logger?: Logger
  ) {
    autoUpdater.autoDownload = false
    autoUpdater.autoInstallOnAppQuit = true
  }

  private wire(): void {
    if (this.wired) return
    this.wired = true
    autoUpdater.on('checking-for-update', () =>
      this.emit({ status: 'checking', version: null, progress: 0, message: null })
    )
    autoUpdater.on('update-available', (info) =>
      this.emit({ status: 'available', version: info.version, progress: 0, message: null })
    )
    autoUpdater.on('update-not-available', () =>
      this.emit({ status: 'none', version: null, progress: 0, message: null })
    )
    autoUpdater.on('download-progress', (p) =>
      this.emit({ status: 'downloading', version: null, progress: p.percent, message: null })
    )
    autoUpdater.on('update-downloaded', (info) =>
      this.emit({ status: 'ready', version: info.version, progress: 100, message: null })
    )
    autoUpdater.on('error', (err) =>
      this.emit({ status: 'error', version: null, progress: 0, message: err.message })
    )
  }

  async check(): Promise<UpdateState> {
    if (is.dev) return { status: 'none', version: null, progress: 0, message: 'Dev' }
    this.wire()
    try {
      const res = await autoUpdater.checkForUpdates()
      // V8 : `updateInfo` est TOUJOURS renseigné, même quand le feed annonce la
      // version déjà installée — la branche « mise à jour disponible » était
      // donc prise systématiquement. Seule la comparaison de versions tranche.
      const distante = res?.updateInfo?.version ?? null
      const installee = app.getVersion()
      if (distante && estPlusRecente(distante, installee)) {
        this.logger?.info('maj', `version ${distante} disponible (installée : ${installee})`)
        return { status: 'available', version: distante, progress: 0, message: null }
      }
      return { status: 'none', version: null, progress: 0, message: null }
    } catch (e) {
      this.logger?.warn('maj', `vérification impossible : ${e instanceof Error ? e.message : String(e)}`)
      return {
        status: 'none',
        version: null,
        progress: 0,
        message: e instanceof Error ? e.message : 'Aucune mise à jour'
      }
    }
  }

  async download(): Promise<void> {
    if (is.dev) return
    this.wire()
    try {
      await autoUpdater.downloadUpdate()
    } catch (e) {
      // Échec non bloquant (souvent : pas de feed app-update.yml), mais il doit
      // laisser une trace, sinon le bouton « Télécharger » ne fait rien de visible.
      const message = e instanceof Error ? e.message : String(e)
      this.logger?.error('maj', `téléchargement impossible : ${message}`)
      this.emit({ status: 'error', version: null, progress: 0, message })
    }
  }

  install(): void {
    if (is.dev) return
    try {
      autoUpdater.quitAndInstall()
    } catch (e) {
      this.logger?.error(
        'maj',
        `installation impossible : ${e instanceof Error ? e.message : String(e)}`
      )
    }
  }
}
