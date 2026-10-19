import { Menu, Tray, nativeImage } from 'electron'

export interface TrayActions {
  show: () => void
  pauseAll: () => void
  resumeAll: () => void
  openDownloadDir: () => void
  quit: () => void
}

const LIBELLES = {
  fr: {
    show: 'Afficher',
    pauseAll: 'Tout mettre en pause',
    resumeAll: 'Tout reprendre',
    openDir: 'Ouvrir le dossier',
    quit: 'Quitter'
  },
  en: {
    show: 'Show',
    pauseAll: 'Pause all',
    resumeAll: 'Resume all',
    openDir: 'Open folder',
    quit: 'Quit'
  }
} as const

/**
 * Icône de la zone de notification (réglage « minimizeToTray »).
 *
 * POURQUOI une classe qui se crée et se détruit à la demande : le réglage se
 * change à chaud depuis les Paramètres. Une icône qui resterait après l'avoir
 * désactivé laisserait croire que fermer la fenêtre ne quitte toujours pas.
 */
export class AppTray {
  private tray: Tray | null = null

  constructor(
    private readonly iconPath: string,
    private readonly actions: TrayActions,
    private readonly onError?: (message: string) => void
  ) {}

  get active(): boolean {
    return this.tray !== null
  }

  /** Crée l'icône si besoin et (re)construit le menu dans la langue donnée. */
  enable(language: string): void {
    try {
      if (!this.tray) {
        const image = nativeImage.createFromPath(this.iconPath)
        // Une image vide donnerait une icône invisible : l'app serait masquée
        // sans aucun moyen de la rouvrir. Mieux vaut ne pas activer la zone.
        if (image.isEmpty()) throw new Error(`icône illisible : ${this.iconPath}`)
        // 32 px : net sur un écran à 200 %, et Windows réduit proprement à 16 px
        // sur un écran à 100 % (l'image source de 256 px serait, elle, baveuse).
        this.tray = new Tray(image.resize({ width: 32, height: 32, quality: 'best' }))
        this.tray.setToolTip('Downloady')
        this.tray.on('click', () => this.actions.show())
        this.tray.on('double-click', () => this.actions.show())
      }
      const t = language === 'en' ? LIBELLES.en : LIBELLES.fr
      this.tray.setContextMenu(
        Menu.buildFromTemplate([
          { label: t.show, click: () => this.actions.show() },
          { type: 'separator' },
          { label: t.pauseAll, click: () => this.actions.pauseAll() },
          { label: t.resumeAll, click: () => this.actions.resumeAll() },
          { label: t.openDir, click: () => this.actions.openDownloadDir() },
          { type: 'separator' },
          { label: t.quit, click: () => this.actions.quit() }
        ])
      )
    } catch (e) {
      this.disable()
      this.onError?.(e instanceof Error ? e.message : String(e))
    }
  }

  disable(): void {
    const tray = this.tray
    this.tray = null
    try {
      if (tray && !tray.isDestroyed()) tray.destroy()
    } catch {
      /* déjà détruite */
    }
  }
}
