import { appendFileSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'fs'
import { join } from 'path'

/** Taille au-delà de laquelle le fichier courant est archivé. */
const MAX_BYTES = 1_000_000
/** Nombre d'archives conservées (downloady.1.log … downloady.3.log). */
const KEEP = 3
/**
 * Longueur maximale d'une entrée. Un stderr de ffmpeg en boucle ou une page
 * d'erreur HTML renvoyée par un site peut peser plusieurs Mo : une seule entrée
 * ferait alors tourner toutes les archives et effacerait l'historique utile.
 */
const MAX_MESSAGE_CHARS = 20_000

export type LogLevel = 'INFO' | 'WARN' | 'ERROR'

/**
 * Journal fichier minimaliste (userData/logs/), avec rotation par taille.
 * Occupation disque bornée : (KEEP + 1) × MAX_BYTES, à une entrée près.
 *
 * POURQUOI : sans trace des arguments réellement passés à yt-dlp/ffmpeg ni du
 * stderr, un échec de post-traitement est totalement silencieux — c'est ce qui
 * a permis aux fichiers Opus/AV1 de sortir sans que personne ne le voie.
 *
 * Le dossier est injecté par le constructeur (pas d'import d'electron ici) :
 * les services journalisés sont compilés tels quels par la suite de tests.
 */
export class Logger {
  private readonly file: string
  /**
   * Taille du fichier courant, suivie en mémoire. POURQUOI : un `statSync` par
   * ligne doublait les appels système pendant un téléchargement bavard. -1 =
   * inconnue, à relire sur le disque.
   */
  private size = -1

  constructor(private readonly dir: string) {
    this.file = join(dir, 'downloady.log')
    try {
      mkdirSync(dir, { recursive: true })
    } catch {
      /* disque en lecture seule : la journalisation devient un no-op */
    }
    this.purgeStrayArchives()
  }

  /** Dossier à ouvrir depuis les Paramètres. */
  get directory(): string {
    return this.dir
  }

  get filePath(): string {
    return this.file
  }

  info(scope: string, message: string): void {
    this.write('INFO', scope, message)
  }

  warn(scope: string, message: string): void {
    this.write('WARN', scope, message)
  }

  error(scope: string, message: string): void {
    this.write('ERROR', scope, message)
  }

  /** Trace une ligne de commande complète (binaire + arguments). */
  command(scope: string, exe: string, args: string[]): void {
    this.write('INFO', scope, `commande : "${exe}" ${args.join(' ')}`)
  }

  private write(level: LogLevel, scope: string, message: string): void {
    try {
      let texte = String(message)
      if (texte.length > MAX_MESSAGE_CHARS) {
        // On garde le début (la commande, le contexte) ET la fin (l'erreur
        // réelle est presque toujours dans les dernières lignes d'un stderr).
        const moitie = MAX_MESSAGE_CHARS / 2
        texte =
          `${texte.slice(0, moitie)}\n… [${texte.length - MAX_MESSAGE_CHARS} caractères omis] …\n` +
          texte.slice(-moitie)
      }
      const ligne = `[${new Date().toISOString()}] ${level} ${scope} — ${texte}\n`
      this.rotateIfNeeded()
      appendFileSync(this.file, ligne, 'utf8')
      this.size += Buffer.byteLength(ligne, 'utf8')
    } catch {
      // Jamais faire échouer l'app à cause d'un log. La taille est relue au
      // prochain passage : le fichier a pu être supprimé ou verrouillé.
      this.size = -1
    }
  }

  private rotateIfNeeded(): void {
    if (this.size < 0) {
      try {
        this.size = statSync(this.file).size
      } catch {
        this.size = 0 // pas encore de fichier
      }
    }
    if (this.size < MAX_BYTES) return
    // On décale les archives : .2 -> .3, .1 -> .2, courant -> .1
    try {
      rmSync(join(this.dir, `downloady.${KEEP}.log`), { force: true })
      for (let i = KEEP - 1; i >= 1; i--) {
        try {
          renameSync(join(this.dir, `downloady.${i}.log`), join(this.dir, `downloady.${i + 1}.log`))
        } catch {
          /* archive inexistante */
        }
      }
      renameSync(this.file, join(this.dir, 'downloady.1.log'))
      this.size = 0
    } catch {
      // Rotation impossible : on continue d'écrire dans le fichier courant, et
      // on relit sa taille réelle au prochain passage.
      this.size = -1
    }
  }

  /**
   * Supprime les archives au-delà de KEEP (laissées par une version qui en
   * gardait davantage) : sans cela, elles resteraient indéfiniment sur le disque.
   */
  private purgeStrayArchives(): void {
    try {
      for (const nom of readdirSync(this.dir)) {
        const n = Number(nom.match(/^downloady\.(\d+)\.log$/)?.[1])
        if (Number.isInteger(n) && n > KEEP) rmSync(join(this.dir, nom), { force: true })
      }
    } catch {
      /* dossier illisible : rien à purger */
    }
  }
}
