import { basename, dirname, extname, join } from 'path'
import { existsSync, readdirSync, statSync, unlinkSync } from 'fs'
import { app } from 'electron'
import { randomUUID } from 'crypto'
import type { YtDlp, RunningDownload } from './YtDlp'
import { RETRY_MESSAGE_PREFIX, type DownloadsDB } from './DownloadsDB'
import type { Settings } from './Settings'
import type { Logger } from './Logger'
import type { DownloadItem, DownloadProgress, DownloadRequest, DownloadStatus } from '../../shared/ipc'
import type { ActionType, VideoContainer } from '../../shared/formats'
import { expectedExt, mergeFormatFor } from '../../shared/formats'
import { classifyError, isPermanent, isRetriable, userMessage } from './errors'

interface QueueCallbacks {
  onProgress: (p: DownloadProgress) => void
  onUpdated: (item: DownloadItem) => void
}

interface JobRuntime {
  clientIndex: number
  autoRetryCount: number
  retryTimer?: NodeJS.Timeout
  cookieFile?: string | null
  userAgent?: string | null
  /** Dernier pourcentage affiché : la barre ne doit jamais reculer (J8). */
  lastPercent: number
  /** Flux déjà terminés (vidéo, puis audio en mode fusion). */
  finishedStreams: number
  /** Flux attendus pour ce job : 2 si yt-dlp doit fusionner, sinon 1. */
  expectedStreams: number
  /** Noms de fichiers visés par yt-dlp : préfixes des résidus à nettoyer. */
  tempPaths: Set<string>
  /** Horodatage du dernier événement de progression envoyé à l'interface. */
  lastEmit: number
  /** Dernier statut envoyé : un changement d'état passe toujours, sans délai. */
  lastStatus: DownloadStatus | null
  /** Horodatage de la dernière écriture de progression en base. */
  lastPersist: number
  /** Reprises déjà tentées avec le MÊME client après une coupure du flux. */
  streamRetries: number
  /** Meilleure hauteur vidéo annoncée pour ce job : référence anti-dégradation. */
  refHeight: number | null
  /** Rang réservé dans le nom du fichier (1 = sans suffixe) ; voir nameSuffix. */
  nameRank?: number
}

/** Un process yt-dlp en cours, avec le numéro de l'exécution qui l'a lancé. */
interface ActiveJob {
  run: RunningDownload
  token: number
}

/**
 * Intervalle minimal entre deux événements de progression d'un même job.
 * POURQUOI : yt-dlp écrit une ligne par bloc reçu, soit des dizaines par
 * seconde et par téléchargement. Chacune partait en IPC et redessinait la
 * liste ; quatre rafraîchissements par seconde suffisent à une barre fluide.
 */
const PROGRESS_EMIT_MS = 250
/** Intervalle minimal entre deux écritures de progression en base. */
const PROGRESS_PERSIST_MS = 1000
/** Attente maximale de la mort d'un process tué (verrous de fichiers Windows). */
const KILL_WAIT_MS = 5000
/**
 * Reprises accordées au même client quand YouTube coupe un flux en cours de
 * route (HTTP 403 après quelques dizaines de Mo). Une relance obtient une
 * nouvelle adresse et reprend le fichier partiel là où il s'est arrêté (-c).
 */
const STREAM_RETRY_MAX = 4
/** En dessous de cette part de la hauteur de référence, la qualité est jugée dégradée. */
const DEGRADED_RATIO = 0.75

/** Runtime neuf (un job qui démarre n'hérite d'aucune progression). */
function newRuntime(partial: Partial<JobRuntime> = {}): JobRuntime {
  return {
    clientIndex: 0,
    autoRetryCount: 0,
    cookieFile: null,
    userAgent: null,
    lastPercent: 0,
    finishedStreams: 0,
    expectedStreams: 1,
    tempPaths: new Set(),
    lastEmit: 0,
    lastStatus: null,
    lastPersist: 0,
    streamRetries: 0,
    refHeight: null,
    ...partial
  }
}

/**
 * Ligne créée par l'éditeur média (conversion, découpe) et non par la file.
 * Elle n'a ni sélecteur ni URL à retélécharger : la passer à yt-dlp donnerait
 * « -f '' ». Même critère que DownloadsDB.reconcile.
 */
function isEditRow(item: DownloadItem): boolean {
  return (
    item.actionType === 'convert' ||
    item.actionType === 'trim' ||
    item.actionType === 'compress' ||
    !item.formatSelector
  )
}

/**
 * File de téléchargements : limiteur de concurrence maison, un child yt-dlp par
 * job, fallback client YouTube et auto-retry (avec exclusions cancel/pause).
 */
export class DownloadQueue {
  private active = new Map<string, ActiveJob>()
  private runtime = new Map<string, JobRuntime>()
  /**
   * Process tués mais pas encore morts. POURQUOI : tant qu'il vit, l'ancien
   * yt-dlp verrouille son .part. Relancer le même job tout de suite (pause puis
   * reprise rapide) faisait échouer le nouveau sur un fichier verrouillé.
   */
  private closing = new Map<string, Promise<void>>()
  /** Numéro d'exécution : distingue un process de celui qui l'a remplacé. */
  private seq = 0

  constructor(
    private readonly ytdlp: YtDlp,
    private readonly db: DownloadsDB,
    private readonly settings: Settings,
    private readonly cb: QueueCallbacks,
    private readonly logger?: Logger
  ) {}

  /** Profil de sortie courant (défaut : compatible montage). */
  private get profile(): 'compatible' | 'max' {
    return this.settings.get('mediaProfile') === 'max' ? 'max' : 'compatible'
  }

  /** Conteneur vidéo demandé dans les réglages (ignoré en profil « max »). */
  private get videoContainer(): VideoContainer {
    return this.settings.get('videoContainer') === 'mkv' ? 'mkv' : 'mp4'
  }

  /** Relu à chaque passage : un changement de réglage s'applique sans relance. */
  private get concurrency(): number {
    const n = Number(this.settings.get('concurrency'))
    return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1
  }

  private get downloadDir(): string {
    return this.settings.get('downloadDir') ?? join(app.getPath('downloads'), 'Downloady')
  }

  /**
   * Relance la file au démarrage (après réconciliation des lignes interrompues).
   * Peut aussi être rappelée à tout moment pour réévaluer la file, par exemple
   * juste après un changement du réglage `concurrency`.
   */
  kickstart(): void {
    this.tick()
  }

  add(req: DownloadRequest): DownloadItem {
    const item: DownloadItem = {
      id: randomUUID().slice(0, 12),
      url: req.url,
      title: req.title,
      thumbnail: req.thumbnail,
      ext: req.ext,
      formatSelector: req.formatSelector,
      actionType: req.actionType,
      subtitleLang: req.subtitleLang,
      section: req.section ?? null,
      status: 'pending',
      progress: 0,
      downloadedBytes: 0,
      totalBytes: null,
      speed: null,
      eta: null,
      filePath: null,
      errorMessage: null,
      createdAt: Date.now(),
      completedAt: null
    }
    this.db.insert(item)
    this.runtime.set(
      item.id,
      newRuntime({ cookieFile: req.cookieFile ?? null, userAgent: req.userAgent ?? null })
    )
    this.cb.onUpdated(item)
    this.tick()
    return item
  }

  pause(id: string): void {
    if (this.pauseOne(id)) this.tick()
  }

  /** Met en pause tout ce qui télécharge ou attend son tour. */
  pauseAll(): void {
    // Les lignes en attente d'abord : sinon chaque place libérée par un arrêt
    // serait aussitôt reprise par la suivante de la file.
    const cibles = [...this.db.byStatus('pending'), ...this.db.byStatus('downloading')]
    for (const item of cibles) this.pauseOne(item.id)
    // Une tentative automatique programmée repartirait toute seule dans
    // quelques secondes : « tout mettre en pause » doit l'arrêter aussi.
    for (const [id, rt] of this.runtime) if (rt.retryTimer) this.pauseOne(id)
    this.tick()
  }

  /**
   * Pause sans relance de la file (l'appelant s'en charge). Renvoie false si
   * la ligne n'est pas dans un état qu'on peut suspendre.
   *
   * POURQUOI ce filtre : la pause écrivait 'paused' sans regarder l'état. Une
   * ligne terminée, ou une conversion ffmpeg en cours, devenait « en pause »
   * puis était renvoyée à yt-dlp à la reprise.
   */
  private pauseOne(id: string): boolean {
    const item = this.db.get(id)
    if (!item) return false
    const attendRetry = item.status === 'error' && Boolean(this.runtime.get(id)?.retryTimer)
    if (!this.active.has(id) && item.status !== 'pending' && !attendRetry) return false
    this.clearRetryTimer(id)
    this.stopProcess(id)
    this.db.setStatus(id, 'paused')
    this.emitUpdated(id)
    return true
  }

  resume(id: string): void {
    if (this.resumeOne(id)) this.tick()
  }

  /** Reprend tout ce qui est en pause. */
  resumeAll(): void {
    for (const item of this.db.byStatus('paused')) this.resumeOne(item.id)
    this.tick()
  }

  /**
   * POURQUOI seulement 'paused' : la reprise acceptait tout sauf 'downloading'.
   * Un appel sur une ligne terminée la retéléchargeait, sur une ligne en
   * post-traitement il lançait un second process sur le même fichier.
   */
  private resumeOne(id: string): boolean {
    const item = this.db.get(id)
    if (!item || item.status !== 'paused' || isEditRow(item)) return false
    this.db.setStatus(id, 'pending')
    this.emitUpdated(id)
    return true
  }

  retry(id: string): void {
    if (this.retryOne(id)) this.tick()
  }

  /** Relance tout ce qui est en erreur (hors conversions/découpes). */
  retryFailed(): void {
    for (const item of this.db.byStatus('error')) this.retryOne(item.id)
    this.tick()
  }

  private retryOne(id: string): boolean {
    const item = this.db.get(id)
    if (!item) return false
    // POURQUOI seulement 'error' : la relance acceptait n'importe quelle ligne.
    // Terminée, elle était retéléchargée par-dessus le fichier livré ; au
    // travail, son process continuait sous un statut 'pending'. Et une ligne
    // d'édition se relance depuis « Mes fichiers », pas par yt-dlp.
    if (item.status !== 'error' || isEditRow(item) || this.active.has(id)) return false
    this.clearRetryTimer(id)
    // Retry manuel : budget d'auto-retry et client réinitialisés, mais on PRÉSERVE
    // les cookies + User-Agent de la session navigateur (contexte anti-blocage).
    const prev = this.runtime.get(id)
    this.runtime.set(
      id,
      newRuntime({
        cookieFile: prev?.cookieFile ?? null,
        userAgent: prev?.userAgent ?? null,
        tempPaths: prev?.tempPaths ?? new Set()
      })
    )
    this.db.setStatus(id, 'pending', null)
    this.emitUpdated(id)
    return true
  }

  async cancel(id: string): Promise<void> {
    this.clearRetryTimer(id)
    const rt = this.runtime.get(id)
    // Résidus connus en mémoire ET en base : après un redémarrage, seule la
    // base se souvient des fichiers partiels d'un téléchargement en pause.
    const residus = new Set<string>([...(rt?.tempPaths ?? []), ...this.db.tempPaths(id)])
    const mort = this.stopProcess(id)
    // La ligne disparaît tout de suite : pendant l'attente ci-dessous, plus
    // aucune action (reprise, nouvelle tentative) ne peut relancer ce job.
    this.runtime.delete(id)
    this.db.remove(id)
    this.tick()
    // Attendre la mort EFFECTIVE : tant que le process vit, il tient ses
    // fichiers ouverts, l'unlink échouerait (verrou Windows) et les résidus
    // resteraient définitivement sur le disque. L'attente est bornée : un
    // process récalcitrant ne doit pas figer l'annulation côté interface.
    if (mort) await mort
    this.cleanupResidues(residus)
    if (rt) this.releaseCookies(rt)
  }

  /**
   * Tue le process du job et le retire des actifs. Renvoie une promesse résolue
   * à sa mort effective (ou après KILL_WAIT_MS), ou null s'il n'y avait rien à
   * attendre. Tant qu'elle court, tick() ne relance pas ce job.
   */
  private stopProcess(id: string): Promise<void> | null {
    const job = this.active.get(id)
    if (!job) return this.closing.get(id) ?? null
    job.run.kill()
    // Retiré des actifs AVANT sa mort : ses derniers événements (progression
    // tamponnée, code de sortie non nul provoqué par taskkill) portent un
    // numéro d'exécution périmé et sont ignorés.
    this.active.delete(id)
    let minuteur: NodeJS.Timeout | undefined
    const mort: Promise<void> = Promise.race([
      job.run.closed,
      new Promise<void>((resolve) => (minuteur = setTimeout(resolve, KILL_WAIT_MS)))
    ]).then(() => {
      if (minuteur) clearTimeout(minuteur)
      if (this.closing.get(id) === mort) {
        this.closing.delete(id)
        this.tick()
      }
    })
    this.closing.set(id, mort)
    return mort
  }

  /**
   * Supprime les fichiers intermédiaires d'un job annulé : .part, .ytdl et
   * fragments .fNNN. Le fichier final, lui, n'est jamais touché.
   *
   * POURQUOI ce filtrage par préfixe : yt-dlp nomme ses résidus à partir du
   * fichier visé (« Titre [id].f137.mp4.part »). On ne touche donc qu'aux
   * fichiers de CE job, jamais à ceux d'un téléchargement encore en cours.
   */
  private cleanupResidues(tempPaths: Iterable<string>): void {
    for (const cible of tempPaths) {
      const dir = dirname(cible)
      const prefixe = basename(cible).replace(/\.[^.]+$/, '')
      // Sans préfixe, le filtre ci-dessous viserait tous les .part du dossier.
      if (!prefixe) continue
      let fichiers: string[]
      try {
        fichiers = readdirSync(dir)
      } catch {
        continue
      }
      for (const nom of fichiers) {
        // Le point final compte : avec un modèle de nom sans identifiant,
        // « Titre » ne doit pas emporter les résidus de « Titre 2 ».
        if (!nom.startsWith(`${prefixe}.`)) continue
        // « .part-Frag12 » : fragments HLS/DASH, laissés sur place eux aussi.
        if (!/\.(part(-Frag\d+(\.part)?)?|ytdl)$/i.test(nom) && !/\.f\d+\./i.test(nom)) continue
        const chemin = join(dir, nom)
        try {
          unlinkSync(chemin)
          this.logger?.info('file', `résidu supprimé après annulation : ${chemin}`)
        } catch (e) {
          this.logger?.warn(
            'file',
            `résidu non supprimé : ${chemin} (${e instanceof Error ? e.message : 'inconnu'})`
          )
        }
      }
    }
  }

  /**
   * Efface le cookies.txt de session dès que le job n'en a plus besoin.
   * POURQUOI : il n'était purgé qu'à l'arrêt propre de l'app — donc jamais
   * après un crash, alors qu'il contient des jetons de session en clair.
   */
  private releaseCookies(rt: JobRuntime): void {
    if (!rt.cookieFile) return
    try {
      unlinkSync(rt.cookieFile)
    } catch {
      /* déjà supprimé */
    }
    rt.cookieFile = null
  }

  clearCompleted(): void {
    this.db.clearCompleted()
  }

  list(): DownloadItem[] {
    return this.db.all()
  }

  private tick(): void {
    if (this.active.size >= this.concurrency) return
    // Du plus ancien au plus récent : une file sert dans l'ordre d'arrivée.
    for (const item of this.db.byStatus('pending')) {
      if (this.active.size >= this.concurrency) break
      // Déjà lancé, ou son ancien process n'a pas fini de mourir (il sera
      // repris par le tick déclenché à sa mort).
      if (this.active.has(item.id) || this.closing.has(item.id)) continue
      this.startJob(item)
    }
  }

  private startJob(item: DownloadItem): void {
    const rt = this.runtime.get(item.id) ?? newRuntime()
    this.runtime.set(item.id, rt)

    // Même vidéo téléchargée une seconde fois (autre résolution, ou à nouveau) :
    // sans suffixe, yt-dlp trouve le fichier du premier téléchargement, répond
    // « déjà téléchargé » et la nouvelle ligne pointait sur l'ancien fichier.
    const outputTemplate = join(
      this.downloadDir,
      this.settings.get('filenameTemplate').replace(/\.%\(ext\)s$/, `${this.nameSuffix(item, rt)}.%(ext)s`)
    )
    const action = (item.actionType as ActionType) ?? 'video'
    // 'progressive' (capture navigateur) ne déclenchait aucun conteneur : le flux
    // natif sortait tel quel. Seul l'audio n'est pas fusionné (--audio-format décide).
    const mergeFormat = mergeFormatFor(action, this.profile, this.videoContainer)

    // Une fusion télécharge DEUX flux à la suite : sans pondération, la barre
    // repart de zéro au second et fait donc deux fois le trajet.
    rt.expectedStreams = mergeFormat && item.formatSelector.includes('+') ? 2 : 1
    rt.lastPercent = 0
    rt.finishedStreams = 0
    rt.lastEmit = 0
    rt.lastStatus = null
    rt.lastPersist = 0

    this.db.setStatus(item.id, 'downloading')
    this.emitUpdated(item.id)

    let finalPath: string | null = null

    // Chaque lancement a son numéro. POURQUOI : un process tué (pause,
    // annulation) parle encore après coup — progression tamponnée, puis code de
    // sortie non nul sous Windows (taskkill ne passe pas par un signal). Ces
    // événements tardifs repassaient la ligne en « téléchargement », ou étaient
    // pris pour l'échec du process SUIVANT du même job : celui-ci était alors
    // retiré des actifs et continuait en orphelin, hors de tout contrôle.
    const token = ++this.seq
    const courant = (): boolean => this.active.get(item.id)?.token === token

    let run: RunningDownload
    try {
      run = this.ytdlp.start(
        {
          url: item.url,
          formatSelector: item.formatSelector,
          outputTemplate,
          mergeFormat,
          audioOnly: action === 'audio',
          subtitleLang: item.subtitleLang,
          section: item.section ?? null,
          clientIndex: rt.clientIndex,
          cookieFile: rt.cookieFile,
          userAgent: rt.userAgent
        },
        {
          onProgress: (p) => {
            if (!courant()) return
            const total = p.totalBytes
            // Taille inconnue : on garde le DERNIER pourcentage connu du job. Le
            // repli sur item.progress référençait le snapshot de création (0), un
            // flux sans total_bytes restait donc bloqué à 0 %.
            const fraction = total && total > 0 ? Math.min(1, p.downloadedBytes / total) : null
            const flux = Math.max(rt.expectedStreams, rt.finishedStreams + 1)
            const brut =
              fraction === null ? rt.lastPercent : ((rt.finishedStreams + fraction) / flux) * 100
            const percent = Math.min(100, Math.max(rt.lastPercent, brut))
            rt.lastPercent = percent
            if (p.status === 'finished') rt.finishedStreams += 1
            // 'processing' seulement quand TOUS les flux sont arrivés : yt-dlp
            // émet 'finished' à la fin de chacun, le statut clignotait.
            const status: DownloadStatus =
              p.status === 'finished' && rt.finishedStreams >= rt.expectedStreams
                ? 'processing'
                : 'downloading'
            const prog: DownloadProgress = {
              id: item.id,
              status,
              progress: percent,
              downloadedBytes: p.downloadedBytes,
              totalBytes: total,
              speed: p.speed,
              eta: p.eta
            }
            // Débit d'événements borné, sauf pour ce qui ne doit pas attendre :
            // un changement d'état et la fin d'un flux (sinon la barre resterait
            // figée juste avant 100 % pendant le post-traitement).
            const now = Date.now()
            const important = status !== rt.lastStatus || p.status === 'finished'
            if (important || now - rt.lastEmit >= PROGRESS_EMIT_MS) {
              rt.lastEmit = now
              rt.lastStatus = status
              this.cb.onProgress(prog)
            }
            if (important || now - rt.lastPersist >= PROGRESS_PERSIST_MS) {
              rt.lastPersist = now
              this.persist(prog)
              // Battement régulier tant qu'un job tourne : c'est lui qui fait
              // démarrer les suivants quand l'utilisateur augmente le nombre de
              // téléchargements simultanés (aucun événement ne le signale ici).
              this.tick()
            }
          },
          onFilePath: (path) => {
            finalPath = path
          },
          onTempPath: (path) => {
            if (rt.tempPaths.has(path)) return
            rt.tempPaths.add(path)
            this.db.addTempPath(item.id, path)
          },
          onResolution: (height) => {
            if (!courant()) return
            if (rt.refHeight === null || height >= rt.refHeight) {
              rt.refHeight = height
              return
            }
            if (height >= rt.refHeight * DEGRADED_RATIO) return
            // Un client de secours qui ne sait fournir que du 360p livrait un
            // « 1080p » de 17 Mo sans aucun message : on refuse plutôt que de
            // tromper l'utilisateur sur ce qu'il obtient.
            this.logger?.warn(
              'file',
              `${item.title} — ${height}p proposé au lieu de ${rt.refHeight}p : tentative refusée`
            )
            this.stopProcess(item.id)
            this.rejectDegraded(item.id, height, rt.refHeight)
          },
          onDone: () => {
            if (!courant()) return
            this.active.delete(item.id)
            // Le job est fini (succès ou fichier invalide) : plus besoin des cookies.
            this.releaseCookies(rt)
            // Un code de sortie 0 ne prouve rien : on vérifie le fichier livré
            // avant de dire à l'utilisateur que c'est terminé.
            const chemin = finalPath ?? ''
            const probleme = this.validateOutput(chemin, action)
            if (probleme) {
              // Même traitement qu'une vraie erreur : un fichier absent ou vide
              // mérite le repli sur un autre client YouTube et l'auto-retry, pas
              // un échec sec.
              this.logger?.error('file', `${item.title} — ${probleme}`)
              this.handleError(item.id, probleme)
              return
            }
            this.db.setCompleted(item.id, chemin)
            // Fichiers partiels laissés par une tentative précédente (autre
            // format, autre client) : le fichier final, lui, n'est pas touché.
            this.cleanupResidues(rt.tempPaths)
            this.runtime.delete(item.id)
            this.logger?.info('file', `${item.title} — fichier livré : ${chemin}`)
            this.emitUpdated(item.id)
            this.tick()
          },
          onWarning: (message) => this.logger?.warn('file', `${item.title}\n${message}`),
          onError: (message) => {
            // Ignoré si le process a été remplacé ou arrêté volontairement. Couvre
            // aussi le doublon 'error' puis 'close' émis pour un même process.
            if (!courant()) return
            this.active.delete(item.id)
            this.handleError(item.id, message)
          }
        }
      )
    } catch (e) {
      // Lancement impossible (URL refusée, binaire absent). Sans ce garde-fou la
      // ligne restait « en téléchargement » pour toujours, sans process, et
      // l'exception remontait jusqu'à l'ajout alors que la ligne existait déjà.
      const message = e instanceof Error ? e.message : String(e)
      this.logger?.error('file', `${item.title} — lancement impossible : ${message}`)
      this.releaseCookies(rt)
      this.db.setStatus(item.id, 'error', `Lancement impossible : ${message}`)
      this.emitUpdated(item.id)
      return
    }
    this.active.set(item.id, { run, token })
  }

  /**
   * Suffixe de nom (« (2) », « (3) »…) quand une autre ligne vise déjà le même
   * fichier : même adresse et même extension de sortie. Vide sinon.
   *
   * Le suffixe doit rester le MÊME d'un lancement à l'autre du job (pause,
   * nouvelle tentative, redémarrage de l'app) pour que la reprise retrouve son
   * fichier partiel : on le relit donc dans les noms déjà visés par ce job.
   */
  private nameSuffix(item: DownloadItem, rt: JobRuntime): string {
    const rang = (path: string): number | null => {
      // « Titre [id] (2).mp4 », « Titre [id] (2).f308.webm »
      const m = /\((\d+)\)(?:\.f\d+)?\.[^.\\/]+$/.exec(path)
      return m ? Number(m[1]) : null
    }
    const suffixe = (n: number): string => {
      // Réservé en mémoire : deux jobs lancés dans la même seconde n'ont encore
      // écrit aucun fichier et choisiraient sinon le même rang.
      rt.nameRank = n
      return n > 1 ? ` (${n})` : ''
    }
    if (rt.nameRank) return suffixe(rt.nameRank)
    const propres = [...rt.tempPaths, ...this.db.tempPaths(item.id)]
    if (propres.length > 0) return suffixe(propres.map(rang).find((r) => r !== null) ?? 1)
    const ext = (i: DownloadItem): string =>
      (i.filePath ? extname(i.filePath).slice(1) : i.ext).toLowerCase()
    const autres = this.db
      .all()
      .filter((o) => o.id !== item.id && o.url === item.url && ext(o) === ext(item))
    if (autres.length === 0) return suffixe(1)
    const pris = new Set<number>([1])
    for (const o of autres) {
      const reserve = this.runtime.get(o.id)?.nameRank
      if (reserve) pris.add(reserve)
      for (const p of [o.filePath ?? '', ...this.db.tempPaths(o.id)]) {
        const n = rang(p)
        if (n) pris.add(n)
      }
    }
    let n = 2
    while (pris.has(n)) n += 1
    return suffixe(n)
  }

  /**
   * Vérifie le fichier réellement produit. Renvoie un message d'erreur, ou null
   * si tout va bien. POURQUOI : yt-dlp peut sortir en code 0 sans rien livrer
   * d'exploitable (post-traitement raté, fragment vide, résidu .part).
   */
  private validateOutput(path: string, action: ActionType): string | null {
    if (!path) return 'Aucun fichier produit : yt-dlp n’a renvoyé aucun chemin.'
    if (/\.(part|ytdl)$/i.test(path)) return `Téléchargement incomplet (résidu ${extname(path)}).`
    if (!existsSync(path)) return `Fichier introuvable après téléchargement : ${path}`
    let size = 0
    try {
      size = statSync(path).size
    } catch {
      return `Fichier illisible : ${path}`
    }
    if (size === 0) return `Fichier vide (0 octet) : ${path}`

    const ext = extname(path).slice(1).toLowerCase()
    if (!ext) return `Fichier sans extension : ${path}`
    // Écart de conteneur : ce n'est pas bloquant (le repli du sélecteur a pu
    // jouer), mais c'est exactement le symptôme qu'on veut voir dans le journal.
    const attendu = expectedExt(
      action,
      this.profile,
      this.settings.get('audioFormat') ?? 'mp3',
      this.videoContainer
    )
    if (attendu !== 'auto' && ext !== attendu) {
      this.logger?.warn('file', `conteneur inattendu : attendu .${attendu}, obtenu .${ext} (${path})`)
    }
    return null
  }

  /** Échec du process COURANT d'un job (l'appelant l'a déjà retiré des actifs). */
  private handleError(id: string, message: string): void {
    // Exclusion : si l'utilisateur a bougé la ligne entre-temps (pause,
    // annulation), ne rien faire. 'processing' reste un état de travail : un
    // échec de post-traitement doit pouvoir être rejoué.
    const item = this.db.get(id)
    if (!item || (item.status !== 'downloading' && item.status !== 'processing')) {
      this.tick()
      return
    }

    const rt = this.runtime.get(id) ?? newRuntime()
    const kind = classifyError(message)

    // 0) Flux coupé en cours de téléchargement : même client, nouvelle adresse,
    // reprise du fichier partiel. Changer de client ici faisait retomber sur un
    // client limité au 360p alors que le premier fonctionnait.
    if (
      /unable to download video data/i.test(message) &&
      /http error 403/i.test(message) &&
      rt.streamRetries < STREAM_RETRY_MAX
    ) {
      rt.streamRetries += 1
      this.runtime.set(id, rt)
      this.logger?.info('file', `${item.title} — flux coupé (403), reprise ${rt.streamRetries}/${STREAM_RETRY_MAX}`)
      this.db.setStatus(id, 'pending', null)
      this.emitUpdated(id)
      this.tick()
      return
    }

    // yt-dlp mort avant d'avoir commencé : une seule relance, au même client.
    if (kind === 'crash' && rt.streamRetries === 0) {
      rt.streamRetries += 1
      this.runtime.set(id, rt)
      this.logger?.warn('file', `${item.title} — yt-dlp n'a pas démarré, nouvelle tentative`)
      this.db.setStatus(id, 'pending', null)
      this.emitUpdated(id)
      this.tick()
      return
    }

    // 1) Fallback client YouTube (tv, mweb…) tant qu'il en reste.
    const clientCount = this.ytdlp.fallbackClientCount(item.url)
    if (isRetriable(kind) && rt.clientIndex + 1 < clientCount) {
      rt.clientIndex += 1
      this.runtime.set(id, rt)
      this.db.setStatus(id, 'pending', null)
      this.emitUpdated(id)
      this.tick()
      return
    }

    // 2) Auto-retry planifié (si activé, sous le plafond, et si l'échec peut
    // encore se résoudre tout seul : une vidéo privée ou un disque plein étaient
    // rejoués N fois pour rien). Le compteur vit dans le runtime du job et
    // n'est remis à zéro que par une relance MANUELLE : pas de boucle infinie.
    const plafond = this.settings.get('autoRetryMaxAttempts')
    if (
      this.settings.get('autoRetryEnabled') &&
      !isPermanent(kind) &&
      rt.autoRetryCount < plafond
    ) {
      rt.autoRetryCount += 1
      rt.clientIndex = 0
      this.runtime.set(id, rt)
      const delay = this.settings.get('autoRetryIntervalSec') * 1000
      this.db.setStatus(id, 'error', `${RETRY_MESSAGE_PREFIX}${rt.autoRetryCount}/${plafond}…`)
      this.emitUpdated(id)
      rt.retryTimer = setTimeout(() => {
        rt.retryTimer = undefined
        if (this.db.get(id)?.status === 'error') {
          this.db.setStatus(id, 'pending', null)
          this.emitUpdated(id)
          this.tick()
        }
      }, delay)
      // La place libérée profite tout de suite au job suivant de la file.
      this.tick()
      return
    }

    // 3) Échec définitif : plus aucune tentative ne suivra, on efface les
    // cookies de session (rt.cookieFile est remis à null, un retry manuel
    // repartira donc sans --cookies plutôt qu'avec un fichier disparu).
    this.releaseCookies(rt)
    this.db.setStatus(id, 'error', userMessage(kind, message))
    this.emitUpdated(id)
    this.tick()
  }

  /** Qualité inférieure à celle annoncée : client suivant, sinon échec explicite. */
  private rejectDegraded(id: string, height: number, attendu: number): void {
    const item = this.db.get(id)
    if (!item) return
    const rt = this.runtime.get(id) ?? newRuntime()
    if (rt.clientIndex + 1 < this.ytdlp.fallbackClientCount(item.url)) {
      rt.clientIndex += 1
      this.runtime.set(id, rt)
      this.db.setStatus(id, 'pending', null)
    } else {
      this.releaseCookies(rt)
      this.db.setStatus(
        id,
        'error',
        `YouTube n’a proposé que du ${height}p au lieu de ${attendu}p. Réessayer dans quelques minutes.`
      )
    }
    this.emitUpdated(id)
    this.tick()
  }

  private clearRetryTimer(id: string): void {
    const rt = this.runtime.get(id)
    if (rt?.retryTimer) {
      clearTimeout(rt.retryTimer)
      rt.retryTimer = undefined
    }
  }

  private persist(p: DownloadProgress): void {
    this.db.updateProgress(p.id, {
      status: p.status,
      progress: p.progress,
      downloadedBytes: p.downloadedBytes,
      totalBytes: p.totalBytes,
      speed: p.speed,
      eta: p.eta
    })
  }

  private emitUpdated(id: string): void {
    const item = this.db.get(id)
    if (item) this.cb.onUpdated(item)
  }

  killAll(): void {
    for (const rt of this.runtime.values()) if (rt.retryTimer) clearTimeout(rt.retryTimer)
    for (const job of this.active.values()) job.run.kill()
    this.active.clear()
  }
}
