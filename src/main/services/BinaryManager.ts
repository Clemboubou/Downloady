import { app } from 'electron'
import { join } from 'path'
import { existsSync } from 'fs'
import { chmod, mkdir, readdir, rename, rm } from 'fs/promises'
import { execFile } from 'child_process'
import { promisify } from 'util'
import extract from 'extract-zip'
import { downloadFile } from './httpDownload'
import type { Logger } from './Logger'
import type { BinaryStatus } from '../../shared/ipc'

const execFileAsync = promisify(execFile)

/** Message lisible d'une exception, pour le journal. */
function message(e: unknown): string {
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

export interface EnsureProgress {
  binary: string
  phase: 'download' | 'extract' | 'done'
  received?: number
  total?: number | null
}

/**
 * Gère les binaires externes (yt-dlp, ffmpeg) dans un dossier user-writable.
 * Téléchargés au premier lancement → conformité GPL (pas de redistribution) et
 * auto-update possible (yt-dlp -U). Jamais bundlés dans app.asar.
 */
export class BinaryManager {
  private readonly binDir = join(app.getPath('userData'), 'bin')
  private readonly platform = currentPlatform()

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
      const { stdout } = await execFileAsync(this.ytdlpPath, ['--version'])
      return stdout.trim()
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
      const { stdout } = await execFileAsync(this.ffmpegPath, ['-version'])
      const first = stdout.split('\n')[0] ?? ''
      const m = first.match(/ffmpeg version (\S+)/)
      return m ? m[1] : first.trim()
    } catch (e) {
      this.logger?.warn('binaires', `ffmpeg -version a échoué : ${message(e)}`)
      return null
    }
  }

  /** Télécharge ce qui manque (yt-dlp + ffmpeg + ffprobe, indispensables). Idempotent. */
  async ensureAll(onProgress?: (p: EnsureProgress) => void): Promise<void> {
    await mkdir(this.binDir, { recursive: true })
    if (!this.hasYtdlp()) await this.installYtdlp(onProgress)
    // Réinstaller aussi quand ffprobe manque : sinon l'installation cassée des
    // versions précédentes (ffprobe effacé avec le dossier temporaire) ne se
    // réparerait jamais, ffmpeg étant présent.
    if (!this.hasFfmpeg() || !this.hasFfprobe()) await this.installFfmpeg(onProgress)
  }

  /** Deno est optionnel (résolution nsig YouTube) — échec non fatal. */
  async ensureDeno(onProgress?: (p: EnsureProgress) => void): Promise<void> {
    if (this.hasDeno()) return
    try {
      await mkdir(this.binDir, { recursive: true })
      const archive = DENO_ARCHIVE[this.platform]
      const zipPath = join(this.binDir, archive)
      const url = `https://github.com/denoland/deno/releases/latest/download/${archive}`
      await downloadFile(url, zipPath, ({ received, total }) =>
        onProgress?.({ binary: 'deno', phase: 'download', received, total })
      )
      const tmpDir = join(this.binDir, 'deno-tmp')
      await rm(tmpDir, { recursive: true, force: true })
      await extract(zipPath, { dir: tmpDir })
      const exe = this.platform === 'win' ? 'deno.exe' : 'deno'
      await rename(join(tmpDir, exe), this.denoPath)
      if (this.platform !== 'win') await chmod(this.denoPath, 0o755)
      await rm(tmpDir, { recursive: true, force: true })
      await rm(zipPath, { force: true })
      onProgress?.({ binary: 'deno', phase: 'done' })
    } catch (e) {
      // Non fatal : yt-dlp fonctionnera sans, avec un throttling possible sur
      // certains formats. Mais c'est LA cause des échecs « nsig » : sans trace,
      // le diagnostic partait sur une fausse piste.
      this.logger?.warn('binaires', `installation de Deno échouée : ${message(e)}`)
    }
  }

  /** Met à jour yt-dlp sur le canal choisi (via -U/--update-to, sinon re-téléchargement). */
  async updateYtdlp(
    onProgress?: (p: EnsureProgress) => void,
    channel: 'stable' | 'nightly' = 'stable'
  ): Promise<string | null> {
    if (this.hasYtdlp()) {
      const args = channel === 'nightly' ? ['--update-to', 'nightly@latest'] : ['-U']
      try {
        await execFileAsync(this.ytdlpPath, args, { timeout: 120_000 })
        return this.ytdlpVersion()
      } catch (e) {
        // fallback : re-télécharger la dernière release stable
        this.logger?.warn('binaires', `yt-dlp ${args.join(' ')} a échoué (${message(e)}) — re-téléchargement`)
      }
    }
    await this.installYtdlp(onProgress)
    return this.ytdlpVersion()
  }

  private async installYtdlp(onProgress?: (p: EnsureProgress) => void): Promise<void> {
    const asset = YTDLP_ASSET[this.platform]
    const url = `https://github.com/yt-dlp/yt-dlp/releases/latest/download/${asset}`
    await downloadFile(url, this.ytdlpPath, ({ received, total }) =>
      onProgress?.({ binary: 'yt-dlp', phase: 'download', received, total })
    )
    if (this.platform !== 'win') await chmod(this.ytdlpPath, 0o755)
    onProgress?.({ binary: 'yt-dlp', phase: 'done' })
  }

  private async installFfmpeg(onProgress?: (p: EnsureProgress) => void): Promise<void> {
    const archive = FFMPEG_ARCHIVE[this.platform]
    if (!archive) throw new Error('Build ffmpeg non géré pour cette plateforme')
    if (this.platform !== 'win') {
      throw new Error('Extraction ffmpeg non-Windows à implémenter (tar.xz)')
    }

    const zipPath = join(this.binDir, archive)
    const url = `https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/${archive}`
    await downloadFile(url, zipPath, ({ received, total }) =>
      onProgress?.({ binary: 'ffmpeg', phase: 'download', received, total })
    )

    onProgress?.({ binary: 'ffmpeg', phase: 'extract' })
    const tmpDir = join(this.binDir, 'ffmpeg-tmp')
    await rm(tmpDir, { recursive: true, force: true })
    await extract(zipPath, { dir: tmpDir })

    // L'archive contient <root>/bin/ffmpeg.exe ET <root>/bin/ffprobe.exe :
    // remonter LES DEUX avant d'effacer le dossier temporaire.
    const roots = await readdir(tmpDir)
    const root = roots[0]
    const srcBin = join(tmpDir, root, 'bin')
    await rename(join(srcBin, 'ffmpeg.exe'), this.ffmpegPath)
    await rename(join(srcBin, 'ffprobe.exe'), this.ffprobePath)
    this.logger?.info('binaires', `ffmpeg + ffprobe installés dans ${this.binDir}`)

    await rm(tmpDir, { recursive: true, force: true })
    await rm(zipPath, { force: true })
    onProgress?.({ binary: 'ffmpeg', phase: 'done' })
  }
}
