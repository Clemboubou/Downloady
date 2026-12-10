import { DatabaseSync } from 'node:sqlite'
import { app } from 'electron'
import { existsSync, renameSync } from 'fs'
import { extname, join, resolve } from 'path'
import type { Logger } from './Logger'
import type { DownloadItem, DownloadStatus } from '../../shared/ipc'

/**
 * Chaîne de migrations : l'entrée d'index 0 fait passer le schéma de la version 0
 * à la version 1, l'entrée 1 de la 1 à la 2, etc.
 *
 * POURQUOI : l'ancienne version écrivait `PRAGMA user_version` sans jamais le
 * lire et se contentait de CREATE TABLE IF NOT EXISTS. Toute colonne ajoutée
 * ensuite n'aurait jamais été créée sur une base déjà existante.
 */
const MIGRATIONS: Array<(db: DatabaseSync) => void> = [
  // v1 — schéma initial.
  (db) =>
    db.exec(`
      CREATE TABLE IF NOT EXISTS downloads (
        id TEXT PRIMARY KEY,
        url TEXT NOT NULL,
        title TEXT NOT NULL,
        thumbnail TEXT,
        ext TEXT NOT NULL,
        formatSelector TEXT NOT NULL,
        actionType TEXT NOT NULL,
        subtitleLang TEXT,
        status TEXT NOT NULL,
        progress REAL DEFAULT 0,
        downloadedBytes INTEGER DEFAULT 0,
        totalBytes INTEGER,
        speed REAL,
        eta INTEGER,
        filePath TEXT,
        errorMessage TEXT,
        createdAt INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_downloads_status ON downloads(status);
      CREATE INDEX IF NOT EXISTS idx_downloads_createdAt ON downloads(createdAt);
    `),

  // v2 — réconcilie `ext` avec l'extension réelle du fichier livré (R5).
  // Les lignes existantes annoncent le format demandé (« m4a ») et non le
  // format obtenu (« webm ») : on répare les données déjà en base.
  (db) => {
    const rows = db
      .prepare(`SELECT id, filePath FROM downloads WHERE filePath IS NOT NULL AND filePath <> ''`)
      .all() as Array<{ id: string; filePath: string }>
    const update = db.prepare(`UPDATE downloads SET ext=? WHERE id=?`)
    for (const r of rows) {
      const ext = extname(String(r.filePath)).slice(1).toLowerCase()
      if (ext) update.run(ext, r.id)
    }
  },

  // v3 — date de fin (`completedAt`) et résidus à nettoyer (`tempPaths`).
  // ALTER TABLE seulement si la colonne manque : la migration reste rejouable
  // sans erreur « duplicate column ». Les lignes déjà terminées gardent
  // completedAt à NULL (date inconnue, on ne l'invente pas).
  (db) => {
    const colonnes = new Set(
      (db.prepare(`PRAGMA table_info(downloads)`).all() as Array<{ name: string }>).map((c) =>
        String(c.name)
      )
    )
    if (!colonnes.has('completedAt')) db.exec(`ALTER TABLE downloads ADD COLUMN completedAt INTEGER`)
    if (!colonnes.has('tempPaths')) db.exec(`ALTER TABLE downloads ADD COLUMN tempPaths TEXT`)
  },

  // v4 — extrait demandé (`section`, « début-fin » en secondes) : il doit
  // survivre à une pause, une reprise et un redémarrage de l'appli.
  (db) => {
    const colonnes = new Set(
      (db.prepare(`PRAGMA table_info(downloads)`).all() as Array<{ name: string }>).map((c) =>
        String(c.name)
      )
    )
    if (!colonnes.has('section')) db.exec(`ALTER TABLE downloads ADD COLUMN section TEXT`)
  }
]

/**
 * Début du message d'attente posé par la file entre deux tentatives
 * automatiques. Partagé avec DownloadQueue : au boot, une ligne restée sur ce
 * message attend un minuteur mort avec l'application (voir reconcile).
 */
export const RETRY_MESSAGE_PREFIX = 'Nouvelle tentative '

type Statement = ReturnType<DatabaseSync['prepare']>

/**
 * Forme canonique d'un chemin pour la comparaison : Windows est insensible à la
 * casse et accepte les deux séparateurs, une comparaison brute laisserait donc
 * passer « c:/x/../x/f.mp4 » comme un chemin « différent » du chemin stocké.
 */
function cheminCanonique(p: string): string {
  const abs = resolve(p)
  return process.platform === 'win32' ? abs.toLowerCase() : abs
}

/**
 * Persistance de la file de téléchargements (node:sqlite, sync API).
 * WAL + synchronous=NORMAL. Réconciliation des lignes interrompues au boot.
 */
export class DownloadsDB {
  private db: DatabaseSync
  /**
   * Requêtes préparées, compilées une seule fois. POURQUOI : updateProgress et
   * get tournent plusieurs fois par seconde et par téléchargement ; recompiler
   * le SQL à chaque appel était du travail perdu sur le thread principal.
   */
  private stmts = new Map<string, Statement>()

  constructor(private readonly logger?: Logger) {
    const dbPath = join(app.getPath('userData'), 'downloads.db')
    this.db = this.ouvrir(dbPath)
    this.migrate()
  }

  private stmt(sql: string): Statement {
    let s = this.stmts.get(sql)
    if (!s) {
      s = this.db.prepare(sql)
      this.stmts.set(sql, s)
    }
    return s
  }

  /** Ouvre la base, règle les PRAGMA et vérifie qu'elle est lisible. */
  private ouvrirEtVerifier(dbPath: string): DatabaseSync {
    const db = new DatabaseSync(dbPath)
    try {
      db.exec('PRAGMA journal_mode = WAL')
      db.exec('PRAGMA synchronous = NORMAL')
      db.exec('PRAGMA busy_timeout = 5000')
      const lignes = db.prepare('PRAGMA quick_check').all() as Array<Record<string, unknown>>
      const verdict = lignes.map((l) => String(Object.values(l)[0])).join(' ; ')
      if (verdict !== 'ok') throw new Error(`base corrompue (quick_check : ${verdict.slice(0, 300)})`)
      return db
    } catch (e) {
      // Fermer AVANT de relancer l'erreur : Windows refuserait de renommer un
      // fichier encore ouvert.
      try {
        db.close()
      } catch {
        /* déjà fermée */
      }
      throw e
    }
  }

  /**
   * Ouverture tolérante à une base corrompue (coupure de courant, disque plein).
   *
   * POURQUOI : une base illisible faisait échouer le constructeur, donc tout le
   * démarrage de l'application, sans issue pour l'utilisateur. Comme pour
   * settings.json, on met le fichier de côté (il reste récupérable) et on
   * repart d'une base vide. Seule une vraie corruption déclenche ce repli : un
   * verrou ou un refus d'accès ne doit surtout pas faire écarter une base saine.
   */
  private ouvrir(dbPath: string): DatabaseSync {
    try {
      return this.ouvrirEtVerifier(dbPath)
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      if (!/corrompue|corrupt|malformed|not a database/i.test(message)) throw e
      const suffixe = `.corrupt-${Date.now()}`
      // Le journal WAL appartient à la base écartée : laissé en place, SQLite
      // tenterait de le rejouer sur la base neuve.
      for (const ext of ['', '-wal', '-shm']) {
        try {
          if (existsSync(dbPath + ext)) renameSync(dbPath + ext, dbPath + suffixe + ext)
        } catch (err) {
          this.logger?.error(
            'db',
            `mise à l'écart impossible (${dbPath + ext}) : ${err instanceof Error ? err.message : String(err)}`
          )
        }
      }
      this.logger?.error(
        'db',
        `downloads.db illisible (${message}) — conservée sous ${dbPath + suffixe}, nouvelle base créée`
      )
      return this.ouvrirEtVerifier(dbPath)
    }
  }

  /** Applique les migrations manquantes en lisant réellement `user_version`. */
  private migrate(): void {
    const row = this.db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined
    const from = Number(row?.user_version ?? 0)
    for (let v = from; v < MIGRATIONS.length; v++) {
      // Migration et numéro de version dans la MÊME transaction : une coupure au
      // milieu ne laisse jamais un schéma à moitié migré sous un mauvais numéro.
      this.db.exec('BEGIN IMMEDIATE')
      try {
        MIGRATIONS[v](this.db)
        this.db.exec(`PRAGMA user_version = ${v + 1}`)
        this.db.exec('COMMIT')
      } catch (e) {
        try {
          this.db.exec('ROLLBACK')
        } catch {
          /* transaction déjà annulée par SQLite */
        }
        throw e
      }
      this.logger?.info('db', `migration ${v} -> ${v + 1} appliquée`)
    }
  }

  /**
   * Au boot : remet d'aplomb les lignes laissées en plan par la fermeture.
   *
   * POURQUOI ce tri : tout repasser en 'pending' relançait aussi les lignes
   * créées par l'éditeur média (conversion, découpe). Elles n'ont pas de
   * sélecteur de format ni d'URL à retélécharger : la file les envoyait à
   * yt-dlp avec « -f '' ». Elles ne sont pas non plus reprenables (le process
   * ffmpeg est mort avec l'app) → on les marque en erreur, l'utilisateur
   * relance la conversion depuis « Mes fichiers ».
   */
  reconcile(): void {
    const interrompu = `status IN ('downloading','processing')`
    // Une ligne d'édition se reconnaît à son actionType, ou à défaut à son
    // sélecteur vide (lignes créées avant l'ajout de ces types).
    const edition = `(actionType IN ('convert','trim','compress') OR formatSelector = '')`

    const edits = this.db
      .prepare(
        `UPDATE downloads SET status='error', errorMessage=?, speed=NULL, eta=NULL
         WHERE ${interrompu} AND ${edition}`
      )
      .run('Traitement interrompu par la fermeture de l’application — à relancer.')

    const reprises = this.db
      .prepare(
        `UPDATE downloads SET status='pending', speed=NULL, eta=NULL
         WHERE ${interrompu} AND NOT ${edition}`
      )
      .run()

    // Une ligne en attente d'une tentative automatique n'a plus de minuteur :
    // il est mort avec l'application. Sans cela elle resterait indéfiniment en
    // erreur sur « Nouvelle tentative 1/3… », message qui promet une suite.
    const relances = this.db
      .prepare(
        `UPDATE downloads SET status='pending', errorMessage=NULL, speed=NULL, eta=NULL
         WHERE status='error' AND errorMessage LIKE ? AND NOT ${edition}`
      )
      .run(`${RETRY_MESSAGE_PREFIX}%`)

    // Une ligne « terminée » dont le fichier a disparu (déplacé, supprimé, ou
    // jamais livré) ment à l'utilisateur : le bouton Ouvrir est un no-op muet.
    const completes = this.db
      .prepare(`SELECT id, filePath FROM downloads WHERE status='completed'`)
      .all() as Array<{ id: string; filePath: string | null }>
    const invalider = this.db.prepare(
      `UPDATE downloads SET status='error', errorMessage=?, completedAt=NULL WHERE id=?`
    )
    let fantomes = 0
    for (const r of completes) {
      if (r.filePath && existsSync(r.filePath)) continue
      invalider.run('Fichier introuvable : il a été déplacé ou supprimé.', r.id)
      fantomes++
    }

    this.logger?.info(
      'db',
      `réconciliation : ${Number(reprises.changes) + Number(relances.changes)} téléchargement(s) repris, ` +
        `${Number(edits.changes)} édition(s) en erreur, ${fantomes} fichier(s) fantôme(s)`
    )
  }

  private rowToItem(r: any): DownloadItem {
    return {
      id: r.id,
      url: r.url,
      title: r.title,
      thumbnail: r.thumbnail ?? null,
      ext: r.ext,
      formatSelector: r.formatSelector,
      actionType: r.actionType,
      subtitleLang: r.subtitleLang ?? null,
      section: r.section ?? null,
      status: r.status as DownloadStatus,
      progress: r.progress ?? 0,
      downloadedBytes: r.downloadedBytes ?? 0,
      totalBytes: r.totalBytes ?? null,
      speed: r.speed ?? null,
      eta: r.eta ?? null,
      filePath: r.filePath ?? null,
      errorMessage: r.errorMessage ?? null,
      createdAt: r.createdAt,
      completedAt: r.completedAt ?? null
    }
  }

  insert(item: DownloadItem): void {
    this.stmt(
      `INSERT INTO downloads
       (id,url,title,thumbnail,ext,formatSelector,actionType,subtitleLang,status,progress,
        downloadedBytes,totalBytes,speed,eta,filePath,errorMessage,createdAt,completedAt,section)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(
      item.id,
      item.url,
      item.title,
      item.thumbnail,
      item.ext,
      item.formatSelector,
      item.actionType,
      item.subtitleLang,
      item.status,
      item.progress,
      item.downloadedBytes,
      item.totalBytes,
      item.speed,
      item.eta,
      item.filePath,
      item.errorMessage,
      item.createdAt,
      item.completedAt ?? null,
      item.section ?? null
    )
  }

  updateProgress(
    id: string,
    p: { status: DownloadStatus; progress: number; downloadedBytes: number; totalBytes: number | null; speed: number | null; eta: number | null }
  ): void {
    this.stmt(
      `UPDATE downloads SET status=?, progress=?, downloadedBytes=?, totalBytes=?, speed=?, eta=? WHERE id=?`
    ).run(p.status, p.progress, p.downloadedBytes, p.totalBytes, p.speed, p.eta, id)
  }

  setStatus(id: string, status: DownloadStatus, errorMessage: string | null = null): void {
    // Tout changement d'état arrête ou redémarre le transfert : le débit et le
    // temps restant d'avant n'ont plus de sens (une ligne en pause affichait
    // encore son ancien débit). Idem pour la date de fin d'une ligne relancée.
    this.stmt(
      `UPDATE downloads SET status=?, errorMessage=?, speed=NULL, eta=NULL, completedAt=NULL WHERE id=?`
    ).run(status, errorMessage, id)
  }

  setCompleted(id: string, filePath: string): void {
    // R5 : l'extension n'est connue qu'APRÈS coup (yt-dlp/ffmpeg décident du
    // conteneur final). On la dérive du chemin réel plutôt que de garder celle
    // devinée par l'UI avant le téléchargement.
    const ext = extname(filePath).slice(1).toLowerCase()
    this.stmt(
      `UPDATE downloads SET status='completed', progress=100, filePath=?,
       ext=COALESCE(NULLIF(?,''), ext), speed=NULL, eta=NULL, errorMessage=NULL,
       completedAt=?, tempPaths=NULL WHERE id=?`
    ).run(filePath, ext, Date.now(), id)
  }

  get(id: string): DownloadItem | null {
    const r = this.stmt(`SELECT * FROM downloads WHERE id=?`).get(id)
    return r ? this.rowToItem(r) : null
  }

  all(): DownloadItem[] {
    const rows = this.stmt(`SELECT * FROM downloads ORDER BY createdAt DESC`).all()
    return rows.map((r) => this.rowToItem(r))
  }

  /**
   * Lignes dans l'un des états donnés, de la PLUS ANCIENNE à la plus récente.
   *
   * POURQUOI cet ordre : la file piochait dans all() (plus récent d'abord) et
   * servait donc le dernier ajouté en premier. Sur un lot de vingt liens, les
   * premiers de la liste passaient en dernier. rowid départage les ajouts de la
   * même milliseconde.
   */
  byStatus(...statuses: DownloadStatus[]): DownloadItem[] {
    if (statuses.length === 0) return []
    const rows = this.stmt(
      `SELECT * FROM downloads WHERE status IN (${statuses.map(() => '?').join(',')})
       ORDER BY createdAt ASC, rowid ASC`
    ).all(...statuses)
    return rows.map((r) => this.rowToItem(r))
  }

  /**
   * Noms de fichiers visés par yt-dlp pour ce téléchargement (préfixes de ses
   * résidus .part). POURQUOI en base : la file ne les gardait qu'en mémoire,
   * annuler après un redémarrage un téléchargement en pause laissait donc ses
   * fichiers partiels sur le disque pour toujours.
   */
  tempPaths(id: string): string[] {
    const r = this.stmt(`SELECT tempPaths FROM downloads WHERE id=?`).get(id) as
      | { tempPaths?: string | null }
      | undefined
    if (!r?.tempPaths) return []
    try {
      const liste: unknown = JSON.parse(String(r.tempPaths))
      return Array.isArray(liste) ? liste.filter((p): p is string => typeof p === 'string') : []
    } catch {
      return []
    }
  }

  addTempPath(id: string, path: string): void {
    const connus = this.tempPaths(id)
    if (connus.includes(path)) return
    this.stmt(`UPDATE downloads SET tempPaths=? WHERE id=?`).run(JSON.stringify([...connus, path]), id)
  }

  /**
   * Le chemin correspond-il à un fichier réellement produit par l'application ?
   *
   * POURQUOI (V2) : shell.openPath lance le programme associé au fichier. Un
   * renderer compromis pouvait donc faire exécuter n'importe quel binaire du
   * disque. La base des téléchargements est la seule liste blanche légitime :
   * l'UI n'ouvre jamais que des `item.filePath`.
   */
  knowsFilePath(path: string): boolean {
    if (!path) return false
    const cible = cheminCanonique(path)
    const rows = this.stmt(
      `SELECT filePath FROM downloads WHERE filePath IS NOT NULL AND filePath <> ''`
    ).all() as Array<{ filePath: string }>
    return rows.some((r) => cheminCanonique(String(r.filePath)) === cible)
  }

  remove(id: string): void {
    this.stmt(`DELETE FROM downloads WHERE id=?`).run(id)
  }

  clearCompleted(): void {
    this.stmt(`DELETE FROM downloads WHERE status='completed'`).run()
  }

  close(): void {
    // Les requêtes préparées appartiennent à la connexion qu'on ferme.
    this.stmts.clear()
    try {
      this.db.exec('PRAGMA wal_checkpoint(FULL)')
      this.db.close()
    } catch (e) {
      // Non bloquant (l'app se ferme), mais un checkpoint refusé explique une
      // base restée en WAL : sans trace, le diagnostic était impossible.
      this.logger?.warn('db', `fermeture incomplète : ${e instanceof Error ? e.message : String(e)}`)
    }
  }
}
