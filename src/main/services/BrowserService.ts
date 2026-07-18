import { WebContentsView, BrowserWindow, session as electronSession } from 'electron'
import type { BrowserNavState, DetectedMedia, Rect } from '../../shared/ipc'

interface BrowserCallbacks {
  onNav: (state: BrowserNavState) => void
  onMedia: (media: DetectedMedia) => void
}

const MEDIA_EXT = /\.(m3u8|mpd|mp4|webm|m4a|mp3|ogg|flac|wav|mov|mkv)(\?|$)/i
const MEDIA_CT = /(mpegurl|dash\+xml|^video\/|^audio\/)/i

/**
 * Navigateur Chromium intégré (WebContentsView) sur une session persistante
 * partagée avec le CookieBridge. Détecte les médias via webRequest.
 */
export class BrowserService {
  private view: WebContentsView | null = null
  private win: BrowserWindow | null = null
  private seen = new Set<string>()
  private webRequestBound = false

  constructor(
    private readonly partition: string,
    private readonly cb: BrowserCallbacks
  ) {}

  private ensureView(win: BrowserWindow): WebContentsView {
    if (this.view && this.win === win) return this.view
    this.win = win
    const view = new WebContentsView({
      webPreferences: { partition: this.partition, contextIsolation: true, sandbox: true }
    })
    this.view = view
    win.contentView.addChildView(view)
    view.setVisible(false)

    const wc = view.webContents
    const emit = (): void => this.cb.onNav(this.navState())
    wc.on('did-start-loading', emit)
    wc.on('did-stop-loading', emit)
    wc.on('did-navigate', () => {
      this.seen.clear()
      emit()
    })
    wc.on('did-navigate-in-page', emit)
    wc.on('page-title-updated', emit)

    this.bindMediaCapture()
    return view
  }

  private bindMediaCapture(): void {
    if (this.webRequestBound) return
    this.webRequestBound = true
    const ses = electronSession.fromPartition(this.partition)

    ses.webRequest.onBeforeRequest({ urls: ['*://*/*'] }, (details, cb) => {
      if (MEDIA_EXT.test(details.url)) this.report(details.url, this.extOf(details.url))
      cb({})
    })
    ses.webRequest.onHeadersReceived({ urls: ['*://*/*'] }, (details, cb) => {
      const ct = (details.responseHeaders?.['content-type']?.[0] ?? '').toLowerCase()
      if (MEDIA_CT.test(ct) && !ct.includes('mp2t')) this.report(details.url, ct.split(';')[0])
      cb({ responseHeaders: details.responseHeaders })
    })
  }

  private extOf(url: string): string {
    const m = url.match(MEDIA_EXT)
    return m ? m[1].toLowerCase() : 'media'
  }

  private report(url: string, type: string): void {
    if (this.seen.has(url)) return
    this.seen.add(url)
    const wc = this.view?.webContents
    this.cb.onMedia({
      url,
      type,
      pageUrl: wc?.getURL() ?? '',
      pageTitle: wc?.getTitle() ?? ''
    })
  }

  private navState(): BrowserNavState {
    const wc = this.view?.webContents
    const hist = wc?.navigationHistory
    return {
      url: wc?.getURL() ?? '',
      title: wc?.getTitle() ?? '',
      loading: wc?.isLoading() ?? false,
      canGoBack: hist?.canGoBack() ?? false,
      canGoForward: hist?.canGoForward() ?? false
    }
  }

  private normalizeUrl(input: string): string {
    const v = input.trim()
    if (/^https?:\/\//i.test(v)) return v
    if (/^[^\s.]+\.[^\s]+$/.test(v) && !v.includes(' ')) return 'https://' + v
    return 'https://www.google.com/search?q=' + encodeURIComponent(v)
  }

  navigate(win: BrowserWindow, url: string): void {
    const view = this.ensureView(win)
    view.webContents.loadURL(this.normalizeUrl(url))
  }

  back(): void {
    this.view?.webContents.navigationHistory.goBack()
  }
  forward(): void {
    this.view?.webContents.navigationHistory.goForward()
  }
  reload(): void {
    this.view?.webContents.reload()
  }
  stop(): void {
    this.view?.webContents.stop()
  }

  setBounds(rect: Rect): void {
    this.view?.setBounds({
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.round(rect.width),
      height: Math.round(rect.height)
    })
  }

  show(win: BrowserWindow): void {
    this.ensureView(win).setVisible(true)
  }
  hide(): void {
    this.view?.setVisible(false)
  }
  clearMedia(): void {
    this.seen.clear()
  }
}
