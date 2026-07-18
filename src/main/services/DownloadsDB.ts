import { DatabaseSync } from 'node:sqlite'
import { app } from 'electron'
import { join } from 'path'
import type { DownloadItem, DownloadStatus } from '../../shared/ipc'

const SCHEMA_VERSION = 1

/**
 * Persistance de la file de téléchargements (node:sqlite, sync API).
 * WAL + synchronous=NORMAL. Réconciliation des lignes interrompues au boot.
 */
export class DownloadsDB {
  private db: DatabaseSync

  constructor() {
    const dbPath = join(app.getPath('userData'), 'downloads.db')
    this.db = new DatabaseSync(dbPath)
    this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec('PRAGMA synchronous = NORMAL')
    this.db.exec('PRAGMA busy_timeout = 5000')
    this.migrate()
  }

  private migrate(): void {
    this.db.exec(`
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
    `)
    this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
  }

  /** Au boot : les lignes "downloading"/"processing" interrompues repassent en pending. */
  reconcile(): void {
    this.db
      .prepare(
        `UPDATE downloads SET status='pending', speed=NULL, eta=NULL
         WHERE status IN ('downloading','processing')`
      )
      .run()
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
    this.db
      .prepare(
        `UPDATE downloads SET status='completed', progress=100, filePath=?, speed=NULL, eta=NULL WHERE id=?`
      )
      .run(filePath, id)
  }

  get(id: string): DownloadItem | null {
    const r = this.db.prepare(`SELECT * FROM downloads WHERE id=?`).get(id)
    return r ? this.rowToItem(r) : null
  }

  all(): DownloadItem[] {
    const rows = this.db.prepare(`SELECT * FROM downloads ORDER BY createdAt DESC`).all()
    return rows.map((r) => this.rowToItem(r))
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
    } catch {
      /* déjà fermée */
    }
  }
}
