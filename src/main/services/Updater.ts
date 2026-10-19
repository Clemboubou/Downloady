import { app } from 'electron'
import { autoUpdater } from 'electron-updater'
import { is } from '@electron-toolkit/utils'
import { existsSync } from 'fs'
import { join } from 'path'
import type { Logger } from './Logger'
import type { UpdateState } from '../../shared/ipc'

/**
 * Compare deux versions sémantiques (« 1.10.0 » > « 1.9.3 »).
 * Renvoie true si `candidate` est strictement plus récente que `courante`.
 */
function estPlusRecente(candidate: string, courante: string): boolean {
  const nums = (v: string): number[] =>
    v
      .replace(/^v/i, '')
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

function brut(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

const SANS_FEED = 'Mises à jour automatiques non disponibles pour cette version.'

/**
 * Traduit une erreur d'electron-updater en phrase courte et rassurante : ses
 * messages bruts (pile d'appels, YAML, codes réseau Chromium) n'ont rien à
 * faire à l'écran. Le détail reste dans le journal.
 */
function lisible(e: unknown): string {
  const m = brut(e)
  if (/app-update\.yml/i.test(m)) return SANS_FEED
  if (
    /ERR_INTERNET_DISCONNECTED|ERR_NAME_NOT_RESOLVED|ERR_NETWORK|ERR_CONNECTION|ERR_TIMED_OUT|ENOTFOUND|EAI_AGAIN|ETIMEDOUT/i.test(
      m
    )
  ) {
    return 'Pas de connexion Internet : mise à jour impossible pour le moment.'
  }
  if (/\b404\b|latest\.yml|Cannot find/i.test(m)) return 'Aucune mise à jour publiée pour le moment.'
  if (/\b(403|429)\b|rate limit/i.test(m)) {
    return 'Le serveur de mises à jour est momentanément indisponible. Réessayez plus tard.'
  }
  if (/sha512|checksum|signature|not signed/i.test(m)) {
    return 'La mise à jour téléchargée est invalide. Réessayez plus tard.'
  }
  if (/EPERM|EBUSY|EACCES/i.test(m)) {
    return "Windows ou l'antivirus bloque le fichier de mise à jour. Réessayez plus tard."
  }
  return 'Mise à jour impossible pour le moment. Réessayez plus tard.'
}

/**
 * Mises à jour applicatives via electron-updater. No-op en dev ou sans feed
 * configuré (app-update.yml). Les événements sont poussés au renderer.
 */
export class Updater {
  private wired = false
  /** Version annoncée par la dernière vérification, si elle est plus récente. */
  private disponible: string | null = null
  /** Version téléchargée, prête à être installée. */
  private prete: string | null = null
  private verification: Promise<UpdateState> | null = null
  private telechargement: Promise<void> | null = null
  private sansFeedSignale = false

  constructor(
    private readonly emit: (s: UpdateState) => void,
    private readonly logger?: Logger
  ) {}

  /**
   * electron-builder n'écrit `app-update.yml` que si un serveur de publication
   * est configuré. Sans lui, electron-updater échoue à chaque appel avec une
   * erreur ENOENT : autant ne pas l'appeler du tout.
   */
  private feedConfigure(): boolean {
    if (!app.isPackaged) return false
    try {
      return existsSync(join(process.resourcesPath, 'app-update.yml'))
    } catch {
      return false
    }
  }

  private signalerSansFeed(): void {
    if (this.sansFeedSignale) return
    this.sansFeedSignale = true
    this.logger?.info('maj', 'aucun serveur de mise à jour configuré : vérification désactivée')
  }

  /** Pousse un état au renderer sans jamais faire échouer l'appelant. */
  private pousser(s: UpdateState): void {
    try {
      this.emit(s)
    } catch (e) {
      this.logger?.warn('maj', `état non transmis : ${brut(e)}`)
    }
  }

  private wire(): void {
    if (this.wired) return
    this.wired = true
    autoUpdater.autoDownload = false
    autoUpdater.autoInstallOnAppQuit = true
    autoUpdater.on('checking-for-update', () =>
      this.pousser({ status: 'checking', version: null, progress: 0, message: null })
    )
    autoUpdater.on('update-available', (info) => {
      // Même garde que dans `check` (V8) : seule une version strictement plus
      // récente compte comme disponible.
      if (!estPlusRecente(info.version, app.getVersion())) return
      this.disponible = info.version
      this.pousser({ status: 'available', version: info.version, progress: 0, message: null })
    })
    autoUpdater.on('update-not-available', () =>
      this.pousser({ status: 'none', version: null, progress: 0, message: null })
    )
    autoUpdater.on('download-progress', (p) =>
      this.pousser({
        status: 'downloading',
        version: this.disponible,
        progress: Math.max(0, Math.min(100, Math.round(p.percent ?? 0))),
        message: null
      })
    )
    autoUpdater.on('update-downloaded', (info) => {
      this.prete = info.version
      this.pousser({ status: 'ready', version: info.version, progress: 100, message: null })
    })
    // Journal seulement. Une vérification impossible (hors ligne, rien de
    // publié) n'est pas une panne de l'application : `check` rend un état
    // « none ». Un téléchargement raté est annoncé par `download`, une seule
    // fois et en français, au lieu du message brut d'electron-updater.
    autoUpdater.on('error', (err) => this.logger?.warn('maj', `electron-updater : ${brut(err)}`))
  }

  check(): Promise<UpdateState> {
    // Un double clic sur « Vérifier » ne lance pas deux requêtes concurrentes.
    this.verification ??= this.verifier().finally(() => {
      this.verification = null
    })
    return this.verification
  }

  private async verifier(): Promise<UpdateState> {
    if (is.dev) return { status: 'none', version: null, progress: 0, message: 'Dev' }
    if (!this.feedConfigure()) {
      this.signalerSansFeed()
      return { status: 'none', version: null, progress: 0, message: SANS_FEED }
    }
    try {
      this.wire()
      const res = await autoUpdater.checkForUpdates()
      // V8 : `updateInfo` est TOUJOURS renseigné, même quand le feed annonce la
      // version déjà installée — la branche « mise à jour disponible » était
      // donc prise systématiquement. Seule la comparaison de versions tranche.
      const distante = res?.updateInfo?.version ?? null
      const installee = app.getVersion()
      if (distante && estPlusRecente(distante, installee)) {
        this.disponible = distante
        this.logger?.info('maj', `version ${distante} disponible (installée : ${installee})`)
        return { status: 'available', version: distante, progress: 0, message: null }
      }
      this.disponible = null
      return { status: 'none', version: null, progress: 0, message: null }
    } catch (e) {
      this.logger?.warn('maj', `vérification impossible : ${brut(e)}`)
      return { status: 'none', version: null, progress: 0, message: lisible(e) }
    }
  }

  download(): Promise<void> {
    this.telechargement ??= this.telecharger().finally(() => {
      this.telechargement = null
    })
    return this.telechargement
  }

  private async telecharger(): Promise<void> {
    if (is.dev) return
    if (!this.feedConfigure()) {
      this.signalerSansFeed()
      this.pousser({ status: 'none', version: null, progress: 0, message: SANS_FEED })
      return
    }
    // Déjà téléchargée : inutile de recommencer, l'installation est possible.
    if (this.prete) {
      this.pousser({ status: 'ready', version: this.prete, progress: 100, message: null })
      return
    }
    // electron-updater exige une vérification préalable (« Please check update
    // first ») : on la fait nous-mêmes plutôt que d'afficher cette erreur.
    if (!this.disponible) {
      const etat = await this.check()
      if (etat.status !== 'available') {
        this.pousser(etat)
        return
      }
    }
    try {
      this.wire()
      this.pousser({ status: 'downloading', version: this.disponible, progress: 0, message: null })
      await autoUpdater.downloadUpdate()
    } catch (e) {
      // Échec non bloquant, mais il doit laisser une trace, sinon le bouton
      // « Télécharger » ne fait rien de visible.
      this.logger?.error('maj', `téléchargement impossible : ${brut(e)}`)
      this.pousser({ status: 'error', version: this.disponible, progress: 0, message: lisible(e) })
    }
  }

  install(): void {
    if (is.dev) return
    // Sans mise à jour téléchargée, quitAndInstall fermerait l'application
    // pour rien : on ne quitte que s'il y a réellement quelque chose à installer.
    if (!this.prete) {
      this.logger?.warn('maj', 'installation demandée sans mise à jour téléchargée : ignorée')
      return
    }
    try {
      autoUpdater.quitAndInstall()
    } catch (e) {
      this.logger?.error('maj', `installation impossible : ${brut(e)}`)
    }
  }
}
