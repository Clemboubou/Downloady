import { app } from 'electron'
import { join } from 'path'
import { existsSync } from 'fs'
import { chmod, mkdir, readdir, rename, rm } from 'fs/promises'
import { execFile } from 'child_process'
import { promisify } from 'util'
import extract from 'extract-zip'
import { downloadFile } from './httpDownload'
import type { BinaryStatus } from '../../shared/ipc'

const execFileAsync = promisify(execFile)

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

  get ytdlpPath(): string {
    return join(this.binDir, this.platform === 'win' ? 'yt-dlp.exe' : 'yt-dlp')
  }

  get ffmpegPath(): string {
    return join(this.binDir, this.platform === 'win' ? 'ffmpeg.exe' : 'ffmpeg')
  }

  get ffmpegDir(): string {
    return this.binDir
  }

  hasYtdlp(): boolean {
    return existsSync(this.ytdlpPath)
  }

  hasFfmpeg(): boolean {
    return existsSync(this.ffmpegPath)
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
      }
    ]
  }

  async ytdlpVersion(): Promise<string | null> {
    if (!this.hasYtdlp()) return null
    try {
      const { stdout } = await execFileAsync(this.ytdlpPath, ['--version'])
      return stdout.trim()
    } catch {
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
    } catch {
      return null
    }
  }

  /** Télécharge ce qui manque. Idempotent. */
  async ensureAll(onProgress?: (p: EnsureProgress) => void): Promise<void> {
    await mkdir(this.binDir, { recursive: true })
    if (!this.hasYtdlp()) await this.installYtdlp(onProgress)
    if (!this.hasFfmpeg()) await this.installFfmpeg(onProgress)
  }

  /** Force la mise à jour de yt-dlp (via -U si présent, sinon re-téléchargement). */
  async updateYtdlp(onProgress?: (p: EnsureProgress) => void): Promise<string | null> {
    if (this.hasYtdlp()) {
      try {
        await execFileAsync(this.ytdlpPath, ['-U'], { timeout: 120_000 })
        return this.ytdlpVersion()
      } catch {
        // fallback : re-télécharger la dernière release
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

    // L'archive contient <root>/bin/ffmpeg.exe — le remonter dans binDir.
    const roots = await readdir(tmpDir)
    const root = roots[0]
    const srcExe = join(tmpDir, root, 'bin', 'ffmpeg.exe')
    await rename(srcExe, this.ffmpegPath)

    await rm(tmpDir, { recursive: true, force: true })
    await rm(zipPath, { force: true })
    onProgress?.({ binary: 'ffmpeg', phase: 'done' })
  }
}
