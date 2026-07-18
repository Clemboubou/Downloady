import { contextBridge, ipcRenderer } from 'electron'
import { IpcChannels, IpcEvents } from '../shared/ipc'

/**
 * API exposée au renderer via contextBridge (zero-trust).
 * Le renderer n'a jamais accès direct à ipcRenderer.
 */
const api = {
  app: {
    getVersion: (): Promise<string> => ipcRenderer.invoke(IpcChannels.GET_APP_VERSION)
  },
  window: {
    minimize: (): Promise<void> => ipcRenderer.invoke(IpcChannels.MINIMIZE),
    maximize: (): Promise<void> => ipcRenderer.invoke(IpcChannels.MAXIMIZE),
    close: (): Promise<void> => ipcRenderer.invoke(IpcChannels.CLOSE)
  },
  /** Abonnement générique à un événement poussé main → renderer. Retourne un unsubscribe. */
  on: (channel: (typeof IpcEvents)[keyof typeof IpcEvents], cb: (payload: unknown) => void) => {
    const listener = (_: unknown, payload: unknown): void => cb(payload)
    ipcRenderer.on(channel, listener)
    return () => ipcRenderer.removeListener(channel, listener)
  }
}

export type DownloadyApi = typeof api

if (process.contextIsolated) {
  contextBridge.exposeInMainWorld('downloady', api)
} else {
  // @ts-ignore (fallback sans isolation — ne devrait pas arriver en prod)
  window.downloady = api
}
