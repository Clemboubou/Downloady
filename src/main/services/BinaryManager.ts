import { app } from 'electron'
import { join } from 'path'
import { existsSync } from 'fs'
import { chmod, copyFile, mkdir, readdir, rename, rm, stat } from 'fs/promises'
import { execFile } from 'child_process'
import { promisify } from 'util'
import extract from 'extract-zip'
import {
  DownloadError,
  describeFsError,
  downloadFile,
  fetchText,
  renameWithRetry
} from './httpDownload'
import type { Logger } from './Logger'
import type { BinaryStatus } from '../../shared/ipc'

const execFileAsync = promisify(execFile)

/** Message lisible d'une exception, pour le journal. */
function message(e: unknown): string {
  if (e instanceof DownloadError && e.detail) return `${e.message} [${e.detail}]`
  return e instanceof Error ? e.message : String(e)
}

type Platform = 'win' | 'mac' | 'linux'

function currentPlatform(): Platform {
  if (process.platform === 'win32') return 'win'
  if (process.platform === 'darwin') return 'mac'
  return 'linux'
}

const YTDLP_ASSET: Record<Platform, string> = {
  win: 'yt-dlp.exe',
  mac: 'yt-dlp_macos',
  linux: 'yt-dlp_linux'
}

// Le canal nightly a son propre dépôt de releases, avec les mêmes noms de fichiers.
const YTDLP_REPO: Record<'stable' | 'nightly', string> = {
  stable: 'yt-dlp/yt-dlp',
  nightly: 'yt-dlp/yt-dlp-nightly-builds'
}

// Builds ffmpeg GPL (BtbN) — archives par plateforme.
const FFMPEG_ARCHIVE: Record<Platform, string | null> = {
  win: 'ffmpeg-master-latest-win64-gpl.zip',
  linux: 'ffmpeg-master-latest-linux64-gpl.tar.xz',
  mac: null // macOS : evermeet.cx, géré séparément si besoin
}

// Deno : runtime JS pour résoudre le challenge nsig de YouTube.
const DENO_ARCHIVE: Record<Platform, string> = {
  win: 'deno-x86_64-pc-windows-msvc.zip',
  mac: 'deno-aarch64-apple-darwin.zip',
  linux: 'deno-x86_64-unknown-linux-gnu.zip'
}

// Tailles plancher : très en dessous des vrais fichiers (≈ 18, 200 et 45 Mo),
// elles écartent seulement la page d'erreur enregistrée à la place du binaire.
const MIN_YTDLP_BYTES = 1024 * 1024
const MIN_FFMPEG_ZIP_BYTES = 20 * 1024 * 1024
const MIN_DENO_ZIP_BYTES = 5 * 1024 * 1024

/** Un exécutable tout juste écrit peut être retenu longtemps par l'antivirus. */
const FIRST_RUN_TIMEOUT_MS = 90_000
const VERSION_TIMEOUT_MS = 30_000

export interface EnsureProgress {
  binary: string
  phase: 'download' | 'extract' | 'done'
  received?: number
  total?: number | null
}

type ProgressListener = (p: EnsureProgress) => void

/**
 * Extrait la somme SHA-256 de `fileName` d'un fichier de sommes publié.
 * Deux formats rencontrés : « <hex>  <fichier> » par ligne (yt-dlp, BtbN) et la
 * sortie PowerShell de Deno (« Hash : <HEX> »), qui ne contient qu'une somme.
 */
function parseSha256(text: string, fileName: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    const m = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line.trim())
    if (m && m[2].trim() === fileName) return m[1].toLowerCase()
  }
  const all = text.match(/\b[0-9a-fA-F]{64}\b/g) ?? []
  return all.length === 1 ? all[0].toLowerCase() : null
}

/**
 * Gère les binaires externes (yt-dlp, ffmpeg) dans un dossier user-writable.
 * Téléchargés au premier lancement → conformité GPL (pas de redistribution) et
 * auto-update possible (yt-dlp -U). Jamais bundlés dans app.asar.
 *
 * Règle d'or des installations : le nouveau binaire est téléchargé, vérifié
 * (SHA-256 publié) et exécuté une fois À CÔTÉ, puis seulement mis en place. Un
 * binaire fonctionnel n'est donc jamais remplacé par un fichier douteux.
 */
export class BinaryManager {
  private readonly binDir = join(app.getPath('userData'), 'bin')
  private readonly platform = currentPlatform()
  /** Opérations en cours, par clé : un second appel rejoint la première. */
  private readonly tasks = new Map<
    string,
    { promise: Promise<unknown>; listeners: Set<ProgressListener> }
  >()
  /** Versions déjà lues, tant que le fichier n'a pas changé (taille + date). */
  private readonly versions = new Map<string, { stamp: string; version: string }>()

  constructor(private readonly logger?: Logger) {}

  get ytdlpPath(): string {
    return join(this.binDir, this.platform === 'win' ? 'yt-dlp.exe' : 'yt-dlp')
  }

  get ffmpegPath(): string {
    return join(this.binDir, this.platform === 'win' ? 'ffmpeg.exe' : 'ffmpeg')
  }

  get ffprobePath(): string {
    return join(this.binDir, this.platform === 'win' ? 'ffprobe.exe' : 'ffprobe')
  }

  get ffmpegDir(): string {
    return this.binDir
  }

  get denoPath(): string {
    return join(this.binDir, this.platform === 'win' ? 'deno.exe' : 'deno')
  }

  /** Dossier des binaires, à injecter dans le PATH des subprocess (nsig via Deno). */
  get dir(): string {
    return this.binDir
  }

  /** Copie de secours de yt-dlp, le temps d'une mise à jour (sans .exe : jamais lancée). */
  private get ytdlpBackupPath(): string {
    return join(this.binDir, 'yt-dlp.bak')
  }

  hasYtdlp(): boolean {
    return existsSync(this.ytdlpPath)
  }

  hasFfmpeg(): boolean {
    return existsSync(this.ffmpegPath)
  }

  /**
   * ffprobe est indispensable : `--ffmpeg-location` désigne un DOSSIER, donc
   * yt-dlp y épingle ffmpeg ET ffprobe sans repli sur le PATH. Sans lui, le
   * post-traitement (extraction audio, remux) échoue ou se dégrade en silence.
   */
  hasFfprobe(): boolean {
    return existsSync(this.ffprobePath)
  }

  hasDeno(): boolean {
    return existsSync(this.denoPath)
  }

  async status(): Promise<BinaryStatus[]> {
    const [ytVer, ffVer] = await Promise.all([this.ytdlpVersion(), this.ffmpegVersion()])
    return [
      {
        name: 'yt-dlp',
        installed: this.hasYtdlp(),
        version: ytVer,
        path: this.hasYtdlp() ? this.ytdlpPath : null
      },
      {
        name: 'ffmpeg',
        installed: this.hasFfmpeg(),
        version: ffVer,
        path: this.hasFfmpeg() ? this.ffmpegPath : null
      },
      {
        name: 'ffprobe',
        installed: this.hasFfprobe(),
        version: null,
        path: this.hasFfprobe() ? this.ffprobePath : null
      },
      {
        name: 'deno',
        installed: this.hasDeno(),
        version: null,
        path: this.hasDeno() ? this.denoPath : null
      }
    ]
  }

  async ytdlpVersion(): Promise<string | null> {
    if (!this.hasYtdlp()) return null
    try {
      return await this.cachedVersion(this.ytdlpPath, ['--version'], (out) => out.trim())
    } catch (e) {
      // Un yt-dlp présent mais qui ne répond pas (antivirus, exe tronqué)
      // s'affichait comme « version inconnue » sans autre explication.
      this.logger?.warn('binaires', `yt-dlp --version a échoué : ${message(e)}`)
      return null
    }
  }

  async ffmpegVersion(): Promise<string | null> {
    if (!this.hasFfmpeg()) return null
    try {
      return await this.cachedVersion(this.ffmpegPath, ['-version'], (out) => {
        const first = out.split('\n')[0] ?? ''
        const m = first.match(/ffmpeg version (\S+)/)
        return m ? m[1] : first.trim()
      })
    } catch (e) {
      this.logger?.warn('binaires', `ffmpeg -version a échoué : ${message(e)}`)
      return null
    }
  }

  /** Télécharge ce qui manque (yt-dlp + ffmpeg + ffprobe, indispensables). Idempotent. */
  ensureAll(onProgress?: (p: EnsureProgress) => void): Promise<void> {
    // Dédoublonné : un double clic sur « Installer » (ou deux fenêtres) ne doit
    // pas lancer deux téléchargements qui écrivent dans les mêmes fichiers.
    return this.shared('ensure', onProgress, async (emit) => {
      await this.prepareDir()
      await this.restoreYtdlpBackup()
      if (!this.hasYtdlp()) await this.installYtdlp(emit, 'stable')
      // Réinstaller aussi quand ffprobe manque : sinon l'installation cassée des
      // versions précédentes (ffprobe effacé avec le dossier temporaire) ne se
      // réparerait jamais, ffmpeg étant présent.
      if (!this.hasFfmpeg() || !this.hasFfprobe()) await this.installFfmpeg(emit)
      // Deno n'était installé qu'au démarrage suivant : toute la première
      // session se passait sans lui. On le lance ici, en fond, sans bloquer.
      void this.ensureDeno()
    })
  }

  /** Deno est optionnel (résolution nsig YouTube) — échec non fatal. */
  ensureDeno(onProgress?: (p: EnsureProgress) => void): Promise<void> {
    if (this.hasDeno()) return Promise.resolve()
    return this.shared('deno', onProgress, async (emit) => {
      try {
        await this.installDeno(emit)
      } catch (e) {
        // Non fatal : yt-dlp fonctionnera sans, avec un throttling possible sur
        // certains formats. Mais c'est LA cause des échecs « nsig » : sans trace,
        // le diagnostic partait sur une fausse piste.
        this.logger?.warn('binaires', `installation de Deno échouée : ${message(e)}`)
      }
    })
  }

  /**
   * Met à jour yt-dlp sur le canal choisi (via -U/--update-to, sinon
   * re-téléchargement). Si tout échoue, le binaire en place reste utilisable.
   */
  updateYtdlp(
    onProgress?: (p: EnsureProgress) => void,
    channel: 'stable' | 'nightly' = 'stable'
  ): Promise<string | null> {
    // Dédoublonné : la mise à jour automatique du démarrage et le bouton des
    // réglages lançaient deux `yt-dlp -U` concurrents sur le même fichier.
    return this.shared('ytdlp-update', onProgress, async (emit) => {
      await this.prepareDir()
      await this.restoreYtdlpBackup()

      const before = await this.ytdlpVersion()
      if (before !== null) {
        const updated = await this.selfUpdateYtdlp(channel)
        if (updated !== null) {
          if (updated !== before) this.logger?.info('binaires', `yt-dlp ${before} → ${updated}`)
          return updated
        }
      }

      // Repli : re-télécharger la dernière release du canal. Le nouveau fichier
      // n'est mis en place qu'une fois vérifié, l'ancien n'est pas touché avant.
      try {
        await this.installYtdlp(emit, channel)
      } catch (e) {
        const current = await this.ytdlpVersion()
        if (current === null) throw e
        this.logger?.warn('binaires', `mise à jour de yt-dlp abandonnée : ${message(e)}`)
        throw new Error(
          `Mise à jour de yt-dlp impossible : ${e instanceof Error ? e.message : String(e)} ` +
            `La version actuelle (${current}) reste utilisable.`
        )
      }
      return this.ytdlpVersion()
    })
  }

  // ── Mécanique commune ──

  /**
   * Exécute `work` une seule fois par clé : un appel concurrent reçoit la même
   * promesse, et sa fonction de progression est abonnée à l'opération en cours.
   */
  private shared<T>(
    key: string,
    onProgress: ProgressListener | undefined,
    work: (emit: ProgressListener) => Promise<T>
  ): Promise<T> {
    const running = this.tasks.get(key)
    if (running) {
      if (onProgress) running.listeners.add(onProgress)
      return running.promise as Promise<T>
    }
    const listeners = new Set<ProgressListener>()
    if (onProgress) listeners.add(onProgress)
    const emit: ProgressListener = (p) => {
      for (const listener of listeners) {
        try {
          listener(p)
        } catch {
          // Fenêtre fermée pendant l'installation : la progression est perdue,
          // l'installation doit quand même aller au bout.
        }
      }
    }
    const promise = work(emit).finally(() => this.tasks.delete(key))
    this.tasks.set(key, { promise, listeners })
    return promise
  }

  /** Crée le dossier des binaires et balaie les restes d'une installation interrompue. */
  private async prepareDir(): Promise<void> {
    try {
      await mkdir(this.binDir, { recursive: true })
    } catch (e) {
      throw describeFsError(e, 'bin') ?? e
    }
    const entries = await readdir(this.binDir).catch(() => [] as string[])
    for (const name of entries) {
      // `.old*` : ancien exécutable écarté pendant qu'il tournait encore.
      if (/\.old(-\d+)?$/.test(name)) {
        await rm(join(this.binDir, name), { force: true }).catch(() => {})
      }
    }
  }

  /** Lance un binaire sans fenêtre console et rend sa sortie standard. */
  private async run(file: string, args: string[], timeout: number): Promise<string> {
    const { stdout } = await execFileAsync(file, args, { timeout, windowsHide: true })
    return stdout
  }

  /**
   * Version d'un binaire, mémorisée tant que le fichier ne change pas :
   * `yt-dlp --version` se décompresse à chaque appel (≈ 1 s), ce qui retardait
   * chaque ouverture des réglages.
   */
  private async cachedVersion(
    file: string,
    args: string[],
    parse: (stdout: string) => string
  ): Promise<string> {
    const s = await stat(file)
    const stamp = `${s.size}:${s.mtimeMs}`
    const hit = this.versions.get(file)
    if (hit && hit.stamp === stamp) return hit.version
    const version = parse(await this.run(file, args, VERSION_TIMEOUT_MS))
    if (version) this.versions.set(file, { stamp, version })
    return version
  }

  /**
   * Exécution de contrôle d'un binaire fraîchement téléchargé. Un fichier qui
   * ne démarre pas (tronqué, mis en quarantaine, mauvaise architecture) est
   * rejeté ici, avant d'avoir remplacé quoi que ce soit.
   */
  private async probe(file: string, args: string[], label: string): Promise<string> {
    try {
      const out = (await this.run(file, args, FIRST_RUN_TIMEOUT_MS)).trim()
      if (!out) throw new Error('sortie vide')
      return out
    } catch (e) {
      this.logger?.warn('binaires', `contrôle de ${label} échoué : ${message(e)}`)
      throw new Error(
        `${label} a été téléchargé mais ne démarre pas. L'antivirus l'a peut-être bloqué : ` +
          `autorisez le dossier de Downloady, puis réessayez.`
      )
    }
  }

  /**
   * Met `src` à la place de `dest`. Windows refuse d'écraser un exécutable en
   * cours d'utilisation mais accepte de le renommer : on l'écarte alors en
   * `.old`, et on le remet en place si la suite échoue.
   */
  private async replaceFile(src: string, dest: string, label: string): Promise<void> {
    try {
      try {
        await renameWithRetry(src, dest, 3)
        return
      } catch (e) {
        if (!existsSync(dest)) throw e
        const aside = `${dest}.old-${Date.now()}`
        await rename(dest, aside)
        try {
          await renameWithRetry(src, dest)
        } catch (e2) {
          await rename(aside, dest).catch(() => {})
          throw e2
        }
        // Encore verrouillé s'il tourne : `prepareDir` le supprimera plus tard.
        await rm(aside, { force: true }).catch(() => {})
      }
    } catch (e) {
      throw describeFsError(e, label) ?? e
    } finally {
      this.versions.delete(dest)
    }
  }

  /** Somme SHA-256 publiée pour `fileName`, ou null si elle n'est pas disponible. */
  private async publishedSha256(sumsUrl: string, fileName: string): Promise<string | null> {
    try {
      const sum = parseSha256(await fetchText(sumsUrl), fileName)
      if (!sum) {
        this.logger?.warn('binaires', `somme SHA-256 de ${fileName} absente de ${sumsUrl}`)
      }
      return sum
    } catch (e) {
      // L'absence de somme ne doit pas empêcher l'installation : la taille et
      // l'exécution de contrôle restent vérifiées.
      this.logger?.warn('binaires', `somme SHA-256 de ${fileName} illisible : ${message(e)}`)
      return null
    }
  }

  private logRetry(label: string): (e: DownloadError, attempt: number, delayMs: number) => void {
    return (e, attempt, delayMs) =>
      this.logger?.warn(
        'binaires',
        `${label} : nouvelle tentative n°${attempt} dans ${Math.round(delayMs / 1000)} s — ${message(e)}`
      )
  }

  // ── yt-dlp ──

  /** Si une mise à jour a été interrompue en laissant yt-dlp absent, remet la copie de secours. */
  private async restoreYtdlpBackup(): Promise<void> {
    if (!existsSync(this.ytdlpBackupPath)) return
    if (!this.hasYtdlp()) {
      try {
        await rename(this.ytdlpBackupPath, this.ytdlpPath)
        this.logger?.warn('binaires', 'yt-dlp restauré depuis la copie de secours')
        return
      } catch (e) {
        this.logger?.warn('binaires', `restauration de yt-dlp impossible : ${message(e)}`)
      }
    }
    await rm(this.ytdlpBackupPath, { force: true }).catch(() => {})
  }

  /**
   * Mise à jour intégrée de yt-dlp (`-U`). Rend la version obtenue, ou null si
   * elle a échoué — auquel cas le binaire d'avant est remis en place s'il a été
   * abîmé (processus tué au milieu du remplacement, par exemple).
   */
  private async selfUpdateYtdlp(channel: 'stable' | 'nightly'): Promise<string | null> {
    const args = channel === 'nightly' ? ['--update-to', 'nightly@latest'] : ['-U']
    const backup = this.ytdlpBackupPath
    const hasBackup = await copyFile(this.ytdlpPath, backup).then(
      () => true,
      () => false
    )
    try {
      try {
        await this.run(this.ytdlpPath, args, 120_000)
      } catch (e) {
        this.logger?.warn('binaires', `yt-dlp ${args.join(' ')} a échoué (${message(e)})`)
        this.versions.delete(this.ytdlpPath)
        if ((await this.ytdlpVersion()) === null && hasBackup) {
          await this.replaceFile(backup, this.ytdlpPath, 'yt-dlp')
          this.logger?.warn('binaires', 'yt-dlp restauré après une mise à jour interrompue')
        }
        return null
      }
      this.versions.delete(this.ytdlpPath)
      const after = await this.ytdlpVersion()
      if (after === null && hasBackup) {
        await this.replaceFile(backup, this.ytdlpPath, 'yt-dlp')
        this.logger?.warn('binaires', 'yt-dlp mis à jour inutilisable : version précédente restaurée')
      }
      return after
    } catch (e) {
      this.logger?.warn('binaires', `restauration de yt-dlp impossible : ${message(e)}`)
      return null
    } finally {
      await rm(backup, { force: true }).catch(() => {})
    }
  }

  private installYtdlp(emit: ProgressListener, channel: 'stable' | 'nightly'): Promise<void> {
    // Clé propre : l'installation initiale et le repli d'une mise à jour
    // écrivent le même fichier temporaire.
    return this.shared('ytdlp-install', emit, async (progress) => {
      const asset = YTDLP_ASSET[this.platform]
      const base = `https://github.com/${YTDLP_REPO[channel]}/releases/latest/download`
      // Téléchargé à côté, avec une extension exécutable pour le contrôle.
      const candidate = join(this.binDir, this.platform === 'win' ? 'yt-dlp.new.exe' : 'yt-dlp.new')
      try {
        await downloadFile(
          `${base}/${asset}`,
          candidate,
          ({ received, total }) => progress({ binary: 'yt-dlp', phase: 'download', received, total }),
          {
            sha256: () => this.publishedSha256(`${base}/SHA2-256SUMS`, asset),
            minSize: MIN_YTDLP_BYTES,
            onRetry: this.logRetry('yt-dlp')
          }
        )
        if (this.platform !== 'win') await chmod(candidate, 0o755)
        const version = await this.probe(candidate, ['--version'], 'yt-dlp')
        await this.replaceFile(candidate, this.ytdlpPath, 'yt-dlp')
        this.logger?.info('binaires', `yt-dlp ${version} installé (${channel})`)
      } finally {
        await rm(candidate, { force: true }).catch(() => {})
      }
      progress({ binary: 'yt-dlp', phase: 'done' })
    })
  }

  // ── ffmpeg / ffprobe ──

  private async installFfmpeg(emit: ProgressListener): Promise<void> {
    const archive = FFMPEG_ARCHIVE[this.platform]
    if (!archive) throw new Error('Build ffmpeg non géré pour cette plateforme')
    if (this.platform !== 'win') {
      throw new Error('Extraction ffmpeg non-Windows à implémenter (tar.xz)')
    }

    const base = 'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest'
    const zipPath = join(this.binDir, archive)
    const tmpDir = join(this.binDir, 'ffmpeg-tmp')
    try {
      await downloadFile(
        `${base}/${archive}`,
        zipPath,
        ({ received, total }) => emit({ binary: 'ffmpeg', phase: 'download', received, total }),
        {
          sha256: () => this.publishedSha256(`${base}/checksums.sha256`, archive),
          minSize: MIN_FFMPEG_ZIP_BYTES,
          onRetry: this.logRetry('ffmpeg')
        }
      )

      emit({ binary: 'ffmpeg', phase: 'extract' })
      await this.extractArchive(zipPath, tmpDir, 'ffmpeg')

      // L'archive contient <root>/bin/ffmpeg.exe ET <root>/bin/ffprobe.exe :
      // remonter LES DEUX avant d'effacer le dossier temporaire.
      const srcBin = await this.findFfmpegBin(tmpDir)
      const newFfmpeg = join(srcBin, 'ffmpeg.exe')
      const newFfprobe = join(srcBin, 'ffprobe.exe')
      await this.probe(newFfmpeg, ['-version'], 'ffmpeg')
      await this.probe(newFfprobe, ['-version'], 'ffprobe')
      await this.replaceFile(newFfprobe, this.ffprobePath, 'ffprobe')
      await this.replaceFile(newFfmpeg, this.ffmpegPath, 'ffmpeg')
      this.logger?.info('binaires', `ffmpeg + ffprobe installés dans ${this.binDir}`)
    } finally {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {})
      await rm(zipPath, { force: true }).catch(() => {})
    }
    emit({ binary: 'ffmpeg', phase: 'done' })
  }

  /** Dossier `bin` de l'archive ffmpeg, sans supposer le nom ni le rang de sa racine. */
  private async findFfmpegBin(tmpDir: string): Promise<string> {
    const candidates = [tmpDir, ...(await readdir(tmpDir)).map((name) => join(tmpDir, name))]
    for (const root of candidates) {
      const bin = join(root, 'bin')
      if (existsSync(join(bin, 'ffmpeg.exe')) && existsSync(join(bin, 'ffprobe.exe'))) return bin
    }
    throw new Error(
      "L'archive ffmpeg téléchargée n'a pas le contenu attendu (ffmpeg.exe et ffprobe.exe introuvables). Réessayez plus tard."
    )
  }

  /**
   * Décompresse une archive dans un dossier temporaire vidé au préalable.
   * extract-zip refuse toute entrée qui sortirait du dossier cible (chemins
   * « .. », liens) : rien ne peut être écrit ailleurs que dans `dir`.
   */
  private async extractArchive(zipPath: string, dir: string, label: string): Promise<void> {
    try {
      await rm(dir, { recursive: true, force: true })
      await extract(zipPath, { dir })
    } catch (e) {
      const fsError = describeFsError(e, label)
      if (fsError) throw fsError
      this.logger?.warn('binaires', `extraction de ${label} échouée : ${message(e)}`)
      throw new Error(`L'archive de ${label} est illisible (téléchargement abîmé ?). Réessayez.`)
    }
  }

  // ── Deno ──

  private async installDeno(emit: ProgressListener): Promise<void> {
    await this.prepareDir()
    const archive = DENO_ARCHIVE[this.platform]
    const base = 'https://github.com/denoland/deno/releases/latest/download'
    const zipPath = join(this.binDir, archive)
    const tmpDir = join(this.binDir, 'deno-tmp')
    try {
      await downloadFile(
        `${base}/${archive}`,
        zipPath,
        ({ received, total }) => emit({ binary: 'deno', phase: 'download', received, total }),
        {
          sha256: () => this.publishedSha256(`${base}/${archive}.sha256sum`, archive),
          minSize: MIN_DENO_ZIP_BYTES,
          onRetry: this.logRetry('deno')
        }
      )
      await this.extractArchive(zipPath, tmpDir, 'deno')
      const candidate = join(tmpDir, this.platform === 'win' ? 'deno.exe' : 'deno')
      if (this.platform !== 'win') await chmod(candidate, 0o755)
      await this.probe(candidate, ['--version'], 'deno')
      await this.replaceFile(candidate, this.denoPath, 'deno')
      this.logger?.info('binaires', `Deno installé dans ${this.binDir}`)
    } finally {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {})
      await rm(zipPath, { force: true }).catch(() => {})
    }
    emit({ binary: 'deno', phase: 'done' })
  }
}
