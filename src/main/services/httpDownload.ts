import { createHash } from 'crypto'
import { createReadStream, createWriteStream } from 'fs'
import { mkdir, rename, rm, stat } from 'fs/promises'
import { basename, dirname } from 'path'
import { pipeline } from 'stream/promises'
import { get } from 'https'
import type { IncomingMessage } from 'http'

export interface HttpProgress {
  received: number
  total: number | null
}

/** Famille d'échec : sert à choisir le message et à décider d'une nouvelle tentative. */
export type DownloadErrorCode =
  | 'offline'
  | 'timeout'
  | 'rate-limit'
  | 'http'
  | 'incomplete'
  | 'integrity'
  | 'locked'
  | 'disk'
  | 'network'

/**
 * Erreur de téléchargement dont le `message` est déjà une phrase française
 * affichable telle quelle (elle remonte jusqu'à l'écran d'installation).
 * Le détail technique reste dans `detail`, pour le journal.
 */
export class DownloadError extends Error {
  constructor(
    readonly code: DownloadErrorCode,
    message: string,
    readonly detail: string = '',
    /** Une nouvelle tentative a-t-elle une chance d'aboutir ? */
    readonly retryable: boolean = false,
    /** Délai demandé par le serveur (`Retry-After`), en millisecondes. */
    readonly retryAfterMs: number | null = null
  ) {
    super(message)
    this.name = 'DownloadError'
  }
}

export interface DownloadOptions {
  /** Redirections suivies au maximum (GitHub → CDN en fait deux). */
  redirects?: number
  /** Nouvelles tentatives après un échec réseau (attente 1 s, 2 s, 4 s, 8 s…). */
  retries?: number
  /** Délai sans aucun octet reçu avant d'abandonner la tentative. */
  idleTimeoutMs?: number
  /**
   * Somme SHA-256 attendue (hexadécimal). Une fonction est appelée APRÈS le
   * transfert : la somme publiée est ainsi lue au plus près du fichier, ce qui
   * évite un faux échec quand la release change entre les deux requêtes.
   * `null` = pas de somme disponible, la vérification est sautée.
   */
  sha256?: string | null | (() => Promise<string | null>)
  /** Taille plancher : en dessous, c'est une page d'erreur, pas le binaire. */
  minSize?: number
  /** Prévenu avant chaque nouvelle tentative (pour le journal). */
  onRetry?: (error: DownloadError, attempt: number, delayMs: number) => void
}

const USER_AGENT = 'Downloady'
const DEFAULT_REDIRECTS = 5
const DEFAULT_RETRIES = 4
const DEFAULT_IDLE_MS = 30_000
/** Une progression par bloc reçu noyait l'IPC (des milliers d'événements/s). */
const PROGRESS_INTERVAL_MS = 100

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

function errnoCode(e: unknown): string {
  return typeof e === 'object' && e !== null && 'code' in e ? String((e as { code: unknown }).code) : ''
}

function rawMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

const LOCK_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const OFFLINE_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'ENETDOWN', 'EHOSTUNREACH'])

/**
 * Traduit une erreur du système de fichiers en phrase compréhensible, ou
 * renvoie null si ce n'en est pas une. `name` = fichier concerné.
 */
export function describeFsError(e: unknown, name: string): DownloadError | null {
  const code = errnoCode(e)
  if (LOCK_CODES.has(code)) {
    return new DownloadError(
      'locked',
      `Windows ou l'antivirus bloque le fichier « ${name} ». Fermez les téléchargements en cours, ` +
        `autorisez le dossier de Downloady dans l'antivirus si besoin, puis réessayez.`,
      rawMessage(e)
    )
  }
  if (code === 'ENOSPC') {
    return new DownloadError(
      'disk',
      `Espace disque insuffisant pour installer « ${name} ». Libérez de la place puis réessayez.`,
      rawMessage(e)
    )
  }
  return null
}

/** Ramène n'importe quelle exception à une DownloadError au message lisible. */
function toDownloadError(e: unknown, name: string): DownloadError {
  if (e instanceof DownloadError) return e
  const fsError = describeFsError(e, name)
  if (fsError) return fsError
  const code = errnoCode(e)
  if (OFFLINE_CODES.has(code)) {
    return new DownloadError(
      'offline',
      'Pas de connexion Internet (ou GitHub est injoignable). Vérifiez votre connexion puis réessayez.',
      rawMessage(e),
      true
    )
  }
  // ECONNRESET, ECONNREFUSED, EPIPE, « aborted », erreurs TLS passagères…
  return new DownloadError(
    'network',
    `La connexion a été interrompue pendant le téléchargement de « ${name} ». Réessayez.`,
    rawMessage(e),
    true
  )
}

/** Erreur correspondant à un statut HTTP autre que 200/206. */
function httpError(res: IncomingMessage, url: string, name: string): DownloadError {
  const status = res.statusCode ?? 0
  const detail = `HTTP ${status} pour ${url}`
  const retryAfter = Number(res.headers['retry-after'])
  const retryAfterMs = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : null
  const quotaEpuise = res.headers['x-ratelimit-remaining'] === '0'
  if (status === 429 || (status === 403 && (quotaEpuise || retryAfterMs !== null))) {
    return new DownloadError(
      'rate-limit',
      'GitHub limite temporairement les téléchargements depuis cette connexion. ' +
        'Patientez quelques minutes puis réessayez.',
      detail,
      // Inutile d'insister si GitHub demande d'attendre longtemps.
      retryAfterMs !== null && retryAfterMs <= 20_000,
      retryAfterMs
    )
  }
  if (status === 404) {
    return new DownloadError(
      'http',
      `« ${name} » est introuvable sur le serveur (la publication a peut-être changé). Réessayez plus tard.`,
      detail
    )
  }
  return new DownloadError(
    'http',
    `Le serveur a refusé le téléchargement de « ${name} » (erreur ${status}). Réessayez plus tard.`,
    detail,
    status >= 500 || status === 408
  )
}

/**
 * Ouvre une requête GET en suivant les redirections et rend la réponse 200/206.
 * Les en-têtes (dont `Range`) sont renvoyés à chaque saut : c'est le CDN final
 * qui les honore, pas github.com.
 */
function openResponse(
  url: string,
  headers: Record<string, string>,
  hops: number,
  idleMs: number,
  name: string
): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      reject(new DownloadError('http', `Adresse de téléchargement invalide pour « ${name} ».`, url))
      return
    }
    // Jamais de repli en clair : un binaire exécutable ne transite qu'en HTTPS.
    if (parsed.protocol !== 'https:') {
      reject(
        new DownloadError('http', `Redirection non sécurisée refusée pour « ${name} ».`, `URL ${url}`)
      )
      return
    }
    const req = get(parsed, { headers: { 'User-Agent': USER_AGENT, ...headers } }, (res) => {
      // Le délai de connexion a joué son rôle ; le corps a son propre minuteur.
      req.setTimeout(0)
      const status = res.statusCode ?? 0
      if (status >= 300 && status < 400 && res.headers.location) {
        res.resume()
        if (hops <= 0) {
          reject(new DownloadError('http', `Trop de redirections pour « ${name} ».`, url))
          return
        }
        let next: string
        try {
          next = new URL(res.headers.location, url).toString()
        } catch {
          reject(new DownloadError('http', `Redirection invalide pour « ${name} ».`, url))
          return
        }
        openResponse(next, headers, hops - 1, idleMs, name).then(resolve, reject)
        return
      }
      if (status !== 200 && status !== 206) {
        res.resume()
        reject(httpError(res, url, name))
        return
      }
      resolve(res)
    })
    req.on('error', (e) => reject(toDownloadError(e, name)))
    req.setTimeout(idleMs, () =>
      req.destroy(
        new DownloadError(
          'timeout',
          `Le serveur ne répond pas (téléchargement de « ${name} »). Vérifiez votre connexion puis réessayez.`,
          `aucune réponse en ${idleMs} ms pour ${url}`,
          true
        )
      )
    )
  })
}

interface TransferResult {
  /** Octets présents dans le fichier partiel à la fin de l'échange. */
  received: number
  total: number | null
}

/**
 * Validateur fort (ETag) du fichier partiel, s'il autorise une reprise. Tenu à
 * jour dès la réception des en-têtes : c'est justement quand l'échange échoue
 * en cours de route qu'on en a besoin pour la tentative suivante.
 */
interface ResumeState {
  etag: string | null
}

/**
 * Un échange HTTP : écrit (ou complète, si `offset` > 0) le fichier partiel.
 * Rejette une DownloadError ; le fichier partiel est laissé en place pour
 * permettre la reprise.
 */
async function transfer(
  url: string,
  partPath: string,
  offset: number,
  state: ResumeState,
  opts: { redirects: number; idleMs: number; name: string },
  report: (p: HttpProgress, force?: boolean) => void
): Promise<TransferResult> {
  const etag = state.etag
  const headers: Record<string, string> = {}
  if (offset > 0 && etag) {
    headers.Range = `bytes=${offset}-`
    // Si le fichier distant a changé entre-temps, le serveur renvoie tout (200).
    headers['If-Range'] = etag
  }
  const res = await openResponse(url, headers, opts.redirects, opts.idleMs, opts.name)

  const remoteEtag = typeof res.headers.etag === 'string' ? res.headers.etag : null
  const length = res.headers['content-length'] ? parseInt(res.headers['content-length'], 10) : NaN
  let received = 0
  let total: number | null = Number.isFinite(length) ? length : null

  if (res.statusCode === 206) {
    // « bytes début-fin/taille » : la reprise n'est valable que si le serveur
    // repart exactement de notre décalage, sur le même fichier.
    const m = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(String(res.headers['content-range'] ?? ''))
    const start = m ? Number(m[1]) : -1
    if (offset === 0 || start !== offset || (etag && remoteEtag && remoteEtag !== etag)) {
      res.destroy()
      state.etag = null
      await rm(partPath, { force: true }).catch(() => {})
      throw new DownloadError(
        'incomplete',
        `La reprise du téléchargement de « ${opts.name} » a échoué. Réessayez.`,
        `réponse partielle incohérente (${res.headers['content-range']}) pour ${url}`,
        true
      )
    }
    received = offset
    total = m && m[3] !== '*' ? Number(m[3]) : total !== null ? offset + total : null
  }

  // Reprise possible seulement avec un validateur fort et le support de Range.
  const resumable =
    remoteEtag !== null && !remoteEtag.startsWith('W/') && res.headers['accept-ranges'] === 'bytes'
  state.etag = resumable ? remoteEtag : null

  const file = createWriteStream(partPath, { flags: res.statusCode === 206 ? 'a' : 'w' })

  // Minuteur d'inactivité : sans lui, une connexion qui se fige (Wi-Fi perdu,
  // veille) laissait l'installation bloquée indéfiniment, sans erreur.
  let idle: NodeJS.Timeout | undefined
  const armIdle = (): void => {
    clearTimeout(idle)
    idle = setTimeout(() => {
      res.destroy(
        new DownloadError(
          'timeout',
          `Le téléchargement de « ${opts.name} » s'est figé. Vérifiez votre connexion puis réessayez.`,
          `aucune donnée reçue pendant ${opts.idleMs} ms`,
          true
        )
      )
    }, opts.idleMs)
  }

  report({ received, total }, true)
  armIdle()
  res.on('data', (chunk: Buffer) => {
    received += chunk.length
    armIdle()
    report({ received, total })
  })

  try {
    await pipeline(res, file)
  } catch (e) {
    throw toDownloadError(e, opts.name)
  } finally {
    clearTimeout(idle)
  }

  // Un flux qui se termine ne veut pas dire « fichier complet » : une coupure
  // réseau donne un fichier tronqué, autrefois renommé en binaire « installé ».
  if ((total !== null && received !== total) || !res.complete) {
    throw new DownloadError(
      'incomplete',
      `Le téléchargement de « ${opts.name} » a été coupé avant la fin. Réessayez.`,
      `${received} octets reçus sur ${total ?? '?'} attendus (${url})`,
      true
    )
  }
  report({ received, total: total ?? received }, true)
  return { received, total }
}

/** Somme SHA-256 d'un fichier, en hexadécimal minuscule. */
export async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256')
  await pipeline(createReadStream(path), hash)
  return hash.digest('hex')
}

/**
 * Remplace `dest` par `src` (renommage atomique). Un antivirus qui analyse le
 * fichier tout juste écrit le verrouille quelques instants : on insiste un peu
 * avant de conclure à un blocage.
 */
export async function renameWithRetry(src: string, dest: string, attempts = 6): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      await rename(src, dest)
      return
    } catch (e) {
      if (!LOCK_CODES.has(errnoCode(e)) || i >= attempts - 1) throw e
      await sleep(300 * (i + 1))
    }
  }
}

function normalizeOptions(o: number | DownloadOptions | undefined): Required<
  Omit<DownloadOptions, 'sha256' | 'onRetry' | 'minSize'>
> &
  Pick<DownloadOptions, 'sha256' | 'onRetry' | 'minSize'> {
  const opts: DownloadOptions = typeof o === 'number' ? { redirects: o } : (o ?? {})
  return {
    redirects: opts.redirects ?? DEFAULT_REDIRECTS,
    retries: opts.retries ?? DEFAULT_RETRIES,
    idleTimeoutMs: opts.idleTimeoutMs ?? DEFAULT_IDLE_MS,
    sha256: opts.sha256,
    minSize: opts.minSize,
    onRetry: opts.onRetry
  }
}

/**
 * Télécharge une URL vers un fichier, en suivant les redirections (GitHub → CDN).
 *
 * - écrit dans `<dest>.part`, renommé seulement une fois complet et vérifié :
 *   `dest` n'est jamais un fichier tronqué, et un `dest` existant reste intact
 *   tant que le remplaçant n'est pas validé ;
 * - en cas de coupure, nouvelles tentatives avec attente croissante, en
 *   reprenant là où le transfert s'est arrêté (`Range` + `If-Range`) ;
 * - toute erreur rejetée est une `DownloadError` au message français.
 *
 * Le 4ᵉ paramètre accepte toujours un simple nombre de redirections.
 */
export async function downloadFile(
  url: string,
  destPath: string,
  onProgress?: (p: HttpProgress) => void,
  options: number | DownloadOptions = DEFAULT_REDIRECTS
): Promise<void> {
  const o = normalizeOptions(options)
  const name = basename(destPath)
  const partPath = destPath + '.part'

  let lastEmit = 0
  const report = (p: HttpProgress, force = false): void => {
    if (!onProgress) return
    const now = Date.now()
    if (!force && now - lastEmit < PROGRESS_INTERVAL_MS) return
    lastEmit = now
    onProgress(p)
  }

  try {
    await mkdir(dirname(destPath), { recursive: true })
    // Un reste d'une session précédente n'a pas de validateur : on repart de zéro.
    await rm(partPath, { force: true })
  } catch (e) {
    throw toDownloadError(e, name)
  }

  const state: ResumeState = { etag: null }
  let integrityFailures = 0
  let failure: DownloadError | null = null

  for (let attempt = 0; attempt <= o.retries; attempt++) {
    try {
      const offset = state.etag ? await stat(partPath).then((s) => s.size, () => 0) : 0
      const result = await transfer(
        url,
        partPath,
        offset,
        state,
        { redirects: o.redirects, idleMs: o.idleTimeoutMs, name },
        report
      )

      if (o.minSize !== undefined && result.received < o.minSize) {
        throw new DownloadError(
          'integrity',
          `Le fichier « ${name} » reçu est anormalement petit : le téléchargement est invalide. Réessayez.`,
          `${result.received} octets reçus, ${o.minSize} attendus au minimum (${url})`,
          true
        )
      }

      const expected = typeof o.sha256 === 'function' ? await o.sha256() : o.sha256
      if (expected) {
        const actual = await sha256File(partPath)
        if (actual !== expected.toLowerCase()) {
          throw new DownloadError(
            'integrity',
            `Le fichier « ${name} » reçu est corrompu (somme de contrôle incorrecte). Réessayez.`,
            `SHA-256 ${actual}, attendu ${expected.toLowerCase()} (${url})`,
            true
          )
        }
      }

      await renameWithRetry(partPath, destPath)
      return
    } catch (e) {
      failure = toDownloadError(e, name)
      if (failure.code === 'integrity') {
        // Un fichier corrompu ne se « reprend » pas : on repart de zéro, une fois.
        integrityFailures++
        state.etag = null
        await rm(partPath, { force: true }).catch(() => {})
        if (integrityFailures > 1) break
      }
      // Hors ligne : une seule nouvelle tentative, inutile de faire patienter.
      if (failure.code === 'offline' && attempt >= 1) break
      if (!failure.retryable || attempt >= o.retries) break

      const delay = failure.retryAfterMs ?? Math.min(1000 * 2 ** attempt, 15_000)
      o.onRetry?.(failure, attempt + 1, delay)
      await sleep(delay)
    }
  }

  await rm(partPath, { force: true }).catch(() => {})
  throw failure ?? new DownloadError('network', `Téléchargement de « ${name} » impossible.`)
}

/** Lit un petit fichier texte distant (sommes de contrôle), avec plafond de taille. */
export async function fetchText(
  url: string,
  options: { redirects?: number; idleTimeoutMs?: number; maxBytes?: number; retries?: number } = {}
): Promise<string> {
  const maxBytes = options.maxBytes ?? 1024 * 1024
  const retries = options.retries ?? 2
  const name = basename(new URL(url).pathname) || url
  let failure: DownloadError | null = null
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await openResponse(
        url,
        {},
        options.redirects ?? DEFAULT_REDIRECTS,
        options.idleTimeoutMs ?? 15_000,
        name
      )
      const chunks: Buffer[] = []
      let size = 0
      const timer = setTimeout(
        () => res.destroy(new Error('délai dépassé')),
        options.idleTimeoutMs ?? 15_000
      )
      try {
        for await (const chunk of res) {
          size += (chunk as Buffer).length
          if (size > maxBytes) {
            res.destroy()
            throw new DownloadError('http', `Réponse trop volumineuse pour « ${name} ».`, url)
          }
          chunks.push(chunk as Buffer)
        }
      } finally {
        clearTimeout(timer)
      }
      return Buffer.concat(chunks).toString('utf8')
    } catch (e) {
      failure = toDownloadError(e, name)
      if (!failure.retryable || failure.code === 'offline' || attempt >= retries) break
      await sleep(failure.retryAfterMs ?? 1000 * 2 ** attempt)
    }
  }
  throw failure ?? new DownloadError('network', `Lecture de « ${name} » impossible.`)
}
