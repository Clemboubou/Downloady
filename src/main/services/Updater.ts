import { autoUpdater } from 'electron-updater'
import { is } from '@electron-toolkit/utils'
import type { UpdateState } from '../../shared/ipc'

/**
 * Mises à jour applicatives via electron-updater. No-op en dev ou sans feed
 * configuré (app-update.yml). Les événements sont poussés au renderer.
 */
export class Updater {
  private wired = false

  constructor(private readonly emit: (s: UpdateState) => void) {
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
      return res?.updateInfo
        ? { status: 'available', version: res.updateInfo.version, progress: 0, message: null }
        : { status: 'none', version: null, progress: 0, message: null }
    } catch (e) {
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
    } catch {
      /* pas de feed */
    }
  }

  install(): void {
    if (is.dev) return
    try {
      autoUpdater.quitAndInstall()
    } catch {
      /* ignore */
    }
  }
}
