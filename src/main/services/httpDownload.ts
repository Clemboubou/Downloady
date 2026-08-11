import { createWriteStream } from 'fs'
import { mkdir, rename, rm } from 'fs/promises'
import { dirname } from 'path'
import { get } from 'https'
import type { IncomingMessage } from 'http'

export interface HttpProgress {
  received: number
  total: number | null
}

/**
 * Télécharge une URL vers un fichier, en suivant les redirections (GitHub → S3).
 * Écrit dans un fichier `.part` puis rename atomique. Rapporte la progression.
 */
export function downloadFile(
  url: string,
  destPath: string,
  onProgress?: (p: HttpProgress) => void,
  redirectsLeft = 5
): Promise<void> {
  return new Promise((resolve, reject) => {
    const doRequest = (currentUrl: string, hops: number): void => {
      const req = get(currentUrl, { headers: { 'User-Agent': 'Downloady' } }, (res: IncomingMessage) => {
        const status = res.statusCode ?? 0

        // Redirection
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume()
          if (hops <= 0) {
            reject(new Error('Trop de redirections'))
            return
          }
          const next = new URL(res.headers.location, currentUrl).toString()
          doRequest(next, hops - 1)
          return
        }

        if (status !== 200) {
          res.resume()
          reject(new Error(`HTTP ${status} pour ${currentUrl}`))
          return
        }

        const total = res.headers['content-length']
          ? parseInt(res.headers['content-length'], 10)
          : null
        let received = 0
        const partPath = destPath + '.part'

        mkdir(dirname(destPath), { recursive: true })
          .then(() => {
            const file = createWriteStream(partPath)
            res.on('data', (chunk: Buffer) => {
              received += chunk.length
              onProgress?.({ received, total })
            })
            res.pipe(file)
            file.on('finish', () => {
              file.close(() => {
                // Un flux qui se termine ne veut pas dire « fichier complet » :
                // une coupure réseau donne un .part tronqué, renommé jusqu'ici en
                // binaire « installé » (ffmpeg.exe illisible, échecs incompréhensibles).
                if (total !== null && received !== total) {
                  rm(partPath, { force: true }).finally(() =>
                    reject(
                      new Error(
                        `Téléchargement incomplet : ${received} octets reçus sur ${total} attendus (${currentUrl})`
                      )
                    )
                  )
                  return
                }
                rename(partPath, destPath).then(resolve).catch(reject)
              })
            })
            file.on('error', (err) => {
              rm(partPath, { force: true }).finally(() => reject(err))
            })
          })
          .catch(reject)
      })
      req.on('error', reject)
      req.setTimeout(60_000, () => req.destroy(new Error('Timeout de téléchargement')))
    }
    doRequest(url, redirectsLeft)
  })
}
