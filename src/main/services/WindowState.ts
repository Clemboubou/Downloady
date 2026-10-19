import { readFileSync, renameSync, rmSync, writeFileSync } from 'fs'

/** Géométrie mémorisée de la fenêtre principale. */
export interface WindowState {
  /** Absents = laisser le système centrer la fenêtre. */
  x?: number
  y?: number
  width: number
  height: number
  maximized: boolean
}

/** Zone utile d'un écran (forme de `Display.workArea`). */
export interface Zone {
  x: number
  y: number
  width: number
  height: number
}

/** Part de la fenêtre qui doit rester visible pour qu'on puisse la rattraper. */
const VISIBLE_MIN = 120

/**
 * Position, taille et état agrandi de la fenêtre, mémorisés entre deux
 * lancements dans userData/window-state.json.
 *
 * POURQUOI sans import d'electron : le chemin du fichier et les écrans sont
 * fournis par l'appelant, la logique de recadrage reste donc testable seule.
 */
export class WindowStateStore {
  constructor(
    private readonly file: string,
    private readonly defauts: { width: number; height: number; minWidth: number; minHeight: number }
  ) {}

  /**
   * Lit l'état mémorisé et le ramène sur un écran visible.
   *
   * POURQUOI ce recadrage : un écran débranché ou une résolution réduite depuis
   * la dernière session laissait la fenêtre hors champ, sans aucun moyen de la
   * récupérer à la souris.
   */
  load(ecrans: Zone[]): WindowState {
    const repli: WindowState = {
      width: this.defauts.width,
      height: this.defauts.height,
      maximized: false
    }
    let brut: unknown
    try {
      brut = JSON.parse(readFileSync(this.file, 'utf-8'))
    } catch {
      return repli // premier lancement ou fichier illisible : valeurs par défaut
    }
    if (typeof brut !== 'object' || brut === null) return repli
    const s = brut as Record<string, unknown>
    const entier = (v: unknown): number | null =>
      typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : null

    const width = entier(s.width)
    const height = entier(s.height)
    if (width === null || height === null) return repli

    const etat: WindowState = {
      width: Math.max(this.defauts.minWidth, width),
      height: Math.max(this.defauts.minHeight, height),
      maximized: s.maximized === true
    }
    const x = entier(s.x)
    const y = entier(s.y)
    if (x === null || y === null) return etat

    // L'écran qui recoupe le plus la fenêtre mémorisée.
    const recouvrement = (z: Zone): { w: number; h: number } => ({
      w: Math.min(x + etat.width, z.x + z.width) - Math.max(x, z.x),
      h: Math.min(y + etat.height, z.y + z.height) - Math.max(y, z.y)
    })
    const ecran = ecrans.find((z) => {
      const r = recouvrement(z)
      return r.w >= VISIBLE_MIN && r.h >= VISIBLE_MIN
    })
    // Aucun écran ne la montre assez : on garde la taille, le système recentre.
    if (!ecran) return etat

    // Une fenêtre plus grande que l'écran est rabotée, puis remise dans le cadre
    // (la barre de titre doit rester attrapable).
    etat.width = Math.min(etat.width, ecran.width)
    etat.height = Math.min(etat.height, ecran.height)
    etat.x = Math.min(Math.max(x, ecran.x), ecran.x + ecran.width - etat.width)
    etat.y = Math.min(Math.max(y, ecran.y), ecran.y + ecran.height - etat.height)
    return etat
  }

  /**
   * Écriture atomique (fichier temporaire puis renommage) : une coupure en
   * pleine écriture ne laisse jamais un JSON tronqué.
   */
  save(etat: WindowState): void {
    const tmp = `${this.file}.tmp`
    try {
      writeFileSync(tmp, JSON.stringify(etat), 'utf-8')
      renameSync(tmp, this.file)
    } catch {
      // Purement cosmétique : la fenêtre s'ouvrira à sa taille par défaut.
      try {
        rmSync(tmp, { force: true })
      } catch {
        /* rien à nettoyer */
      }
    }
  }
}
