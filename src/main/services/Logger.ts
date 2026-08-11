import { appendFileSync, mkdirSync, renameSync, rmSync, statSync } from 'fs'
import { join } from 'path'

/** Taille au-delà de laquelle le fichier courant est archivé. */
const MAX_BYTES = 1_000_000
/** Nombre d'archives conservées (downloady.1.log … downloady.3.log). */
const KEEP = 3

export type LogLevel = 'INFO' | 'WARN' | 'ERROR'

/**
 * Journal fichier minimaliste (userData/logs/), avec rotation par taille.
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

  constructor(private readonly dir: string) {
    this.file = join(dir, 'downloady.log')
    try {
      mkdirSync(dir, { recursive: true })
    } catch {
      /* disque en lecture seule : la journalisation devient un no-op */
    }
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
      this.rotateIfNeeded()
      appendFileSync(this.file, `[${new Date().toISOString()}] ${level} ${scope} — ${message}\n`, 'utf8')
    } catch {
      /* jamais faire échouer l'app à cause d'un log */
    }
  }

  private rotateIfNeeded(): void {
    let size = 0
    try {
      size = statSync(this.file).size
    } catch {
      return // pas encore de fichier
    }
    if (size < MAX_BYTES) return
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
    } catch {
      /* rotation impossible : on continue d'écrire dans le fichier courant */
    }
  }
}
