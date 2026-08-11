import { DatabaseSync } from 'node:sqlite'
import { app } from 'electron'
import { existsSync } from 'fs'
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
  }
]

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

  constructor(private readonly logger?: Logger) {
    const dbPath = join(app.getPath('userData'), 'downloads.db')
    this.db = new DatabaseSync(dbPath)
    this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec('PRAGMA synchronous = NORMAL')
    this.db.exec('PRAGMA busy_timeout = 5000')
    this.migrate()
  }

  /** Applique les migrations manquantes en lisant réellement `user_version`. */
  private migrate(): void {
    const row = this.db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined
    const from = Number(row?.user_version ?? 0)
    for (let v = from; v < MIGRATIONS.length; v++) {
      MIGRATIONS[v](this.db)
      this.db.exec(`PRAGMA user_version = ${v + 1}`)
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
    const edition = `(actionType IN ('convert','trim') OR formatSelector = '')`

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

    // Une ligne « terminée » dont le fichier a disparu (déplacé, supprimé, ou
    // jamais livré) ment à l'utilisateur : le bouton Ouvrir est un no-op muet.
    const completes = this.db
      .prepare(`SELECT id, filePath FROM downloads WHERE status='completed'`)
      .all() as Array<{ id: string; filePath: string | null }>
    const invalider = this.db.prepare(`UPDATE downloads SET status='error', errorMessage=? WHERE id=?`)
    let fantomes = 0
    for (const r of completes) {
      if (r.filePath && existsSync(r.filePath)) continue
      invalider.run('Fichier introuvable : il a été déplacé ou supprimé.', r.id)
      fantomes++
    }

    this.logger?.info(
      'db',
      `réconciliation : ${Number(reprises.changes)} téléchargement(s) repris, ` +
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
      status: r.status as DownloadStatus,
      progress: r.progress ?? 0,
      downloadedBytes: r.downloadedBytes ?? 0,
      totalBytes: r.totalBytes ?? null,
      speed: r.speed ?? null,
      eta: r.eta ?? null,
      filePath: r.filePath ?? null,
      errorMessage: r.errorMessage ?? null,
      createdAt: r.createdAt
    }
  }

  insert(item: DownloadItem): void {
    this.db
      .prepare(
        `INSERT INTO downloads
         (id,url,title,thumbnail,ext,formatSelector,actionType,subtitleLang,status,progress,
          downloadedBytes,totalBytes,speed,eta,filePath,errorMessage,createdAt)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(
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
        item.createdAt
      )
  }

  updateProgress(
    id: string,
    p: { status: DownloadStatus; progress: number; downloadedBytes: number; totalBytes: number | null; speed: number | null; eta: number | null }
  ): void {
    this.db
      .prepare(
        `UPDATE downloads SET status=?, progress=?, downloadedBytes=?, totalBytes=?, speed=?, eta=? WHERE id=?`
      )
      .run(p.status, p.progress, p.downloadedBytes, p.totalBytes, p.speed, p.eta, id)
  }

  setStatus(id: string, status: DownloadStatus, errorMessage: string | null = null): void {
    this.db
      .prepare(`UPDATE downloads SET status=?, errorMessage=? WHERE id=?`)
      .run(status, errorMessage, id)
  }

  setCompleted(id: string, filePath: string): void {
    // R5 : l'extension n'est connue qu'APRÈS coup (yt-dlp/ffmpeg décident du
    // conteneur final). On la dérive du chemin réel plutôt que de garder celle
    // devinée par l'UI avant le téléchargement.
    const ext = extname(filePath).slice(1).toLowerCase()
    this.db
      .prepare(
        `UPDATE downloads SET status='completed', progress=100, filePath=?,
         ext=COALESCE(NULLIF(?,''), ext), speed=NULL, eta=NULL WHERE id=?`
      )
      .run(filePath, ext, id)
  }

  get(id: string): DownloadItem | null {
    const r = this.db.prepare(`SELECT * FROM downloads WHERE id=?`).get(id)
    return r ? this.rowToItem(r) : null
  }

  all(): DownloadItem[] {
    const rows = this.db.prepare(`SELECT * FROM downloads ORDER BY createdAt DESC`).all()
    return rows.map((r) => this.rowToItem(r))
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
    const rows = this.db
      .prepare(`SELECT filePath FROM downloads WHERE filePath IS NOT NULL AND filePath <> ''`)
      .all() as Array<{ filePath: string }>
    return rows.some((r) => cheminCanonique(String(r.filePath)) === cible)
  }

  remove(id: string): void {
    this.db.prepare(`DELETE FROM downloads WHERE id=?`).run(id)
  }

  clearCompleted(): void {
    this.db.prepare(`DELETE FROM downloads WHERE status='completed'`).run()
  }

  close(): void {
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
