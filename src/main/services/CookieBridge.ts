import { session as electronSession, type Session } from 'electron'
import { app } from 'electron'
import { join } from 'path'
import { randomUUID } from 'crypto'
import { chmod, mkdir, writeFile } from 'fs/promises'

/**
 * Exporte les cookies d'une session Electron (le navigateur intégré) vers un
 * fichier cookies.txt Netscape utilisable par yt-dlp. Contourne totalement
 * l'App-Bound Encryption de Chrome : on lit la session Chromium de l'app.
 */
export class CookieBridge {
  private readonly tmpDir = join(app.getPath('userData'), 'tmp')

  constructor(private readonly partition: string) {}

  private get session(): Session {
    return electronSession.fromPartition(this.partition)
  }

  /** User-Agent de la session (à réutiliser pour rester cohérent). */
  userAgent(): string {
    return this.session.getUserAgent()
  }

  /**
   * Écrit un cookies.txt Netscape pour l'URL donnée et renvoie son chemin,
   * ou null si aucun cookie pertinent.
   */
  async exportForUrl(url: string): Promise<string | null> {
    let host: string
    try {
      host = new URL(url).hostname
    } catch {
      return null
    }

    // Cookies de l'hôte + ceux de ses domaines parents, et RIEN d'autre.
    // POURQUOI la comparaison est stricte : un simple endsWith laissait passer
    // « evil-youtube.com » pour l'hôte « youtube.com ». Ces cookies partaient
    // ensuite dans le cookies.txt donné à yt-dlp, donc au serveur distant.
    const cookies = await this.session.cookies.get({})
    const applicable = cookies.filter((c) => {
      const dom = c.domain?.replace(/^\./, '') ?? ''
      return dom !== '' && (host === dom || host.endsWith('.' + dom))
    })
    if (applicable.length === 0) return null

    const lines = ['# Netscape HTTP Cookie File', '# Généré par Downloady', '']
    for (const c of applicable) {
      const domain = c.domain ?? host
      const includeSub = domain.startsWith('.') ? 'TRUE' : 'FALSE'
      const path = c.path ?? '/'
      const secure = c.secure ? 'TRUE' : 'FALSE'
      const expiry = c.expirationDate ? Math.floor(c.expirationDate) : 0
      lines.push([domain, includeSub, path, secure, expiry, c.name, c.value].join('\t'))
    }

    await mkdir(this.tmpDir, { recursive: true })
    const safeHost = host.replace(/[^a-z0-9.-]/gi, '_')
    // Un fichier par export : la file le supprime dès la fin du job, un nom
    // partagé entre deux jobs du même hôte casserait celui qui tourne encore.
    const file = join(this.tmpDir, `cookies-${safeHost}-${randomUUID().slice(0, 8)}.txt`)
    // 0600 : ce fichier contient des jetons de session en clair. Le mode passé à
    // writeFile ne s'applique qu'à la création, d'où le chmod explicite.
    await writeFile(file, lines.join('\n'), { encoding: 'utf-8', mode: 0o600 })
    await chmod(file, 0o600).catch(() => {
      /* système de fichiers sans permissions POSIX (FAT/exFAT) */
    })
    return file
  }
}
