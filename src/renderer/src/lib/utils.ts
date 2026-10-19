import { clsx, type ClassValue } from 'clsx'
import { twMerge } from 'tailwind-merge'

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs))
}

/**
 * Extension réellement livrée. Le chemin du fichier fait foi : la colonne `ext`
 * de la base a été devinée AVANT le téléchargement et peut mentir (badge
 * « M4A » devant un .webm).
 */
export function realExt(filePath: string | null, fallback: string): string {
  const m = filePath ? /\.([^./\\]+)$/.exec(filePath) : null
  return (m ? m[1] : fallback).toLowerCase()
}

/**
 * Message réellement utile d'une erreur IPC.
 *
 * POURQUOI : Electron enrobe l'erreur du process main
 * (« Error invoking remote method 'download:cancel': Error: <vrai message> ») ;
 * afficher la chaîne brute noie l'information, l'ignorer la perd complètement.
 */
export function ipcErrorMessage(e: unknown): string {
  const brut = e instanceof Error ? e.message : String(e)
  const m = /Error invoking remote method '[^']*':\s*(?:[\w.]*Error:\s*)?([\s\S]*)/.exec(brut)
  return ((m ? m[1] : brut).trim() || 'Erreur inconnue').slice(0, 300)
}

/** Nombre exploitable : ni null, ni NaN, ni infini, et strictement positif. */
function positif(n: number | null | undefined): n is number {
  return typeof n === 'number' && Number.isFinite(n) && n > 0
}

export function formatBytes(n: number | null | undefined): string {
  if (!positif(n)) return '—'
  const units = ['o', 'Ko', 'Mo', 'Go', 'To']
  let i = 0
  let v = n
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  // 1023,7 Ko s'arrondirait en « 1024 Ko » : on passe à l'unité suivante.
  if (Math.round(v) >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  return `${v.toFixed(v < 10 && i > 0 ? 1 : 0)} ${units[i]}`
}

export function formatSpeed(n: number | null | undefined): string {
  // Sans ce test, une vitesse NaN (yt-dlp sans débit connu) donnait « —/s ».
  if (!positif(n)) return ''
  return `${formatBytes(n)}/s`
}

export function formatEta(s: number | null | undefined): string {
  if (!positif(s)) return ''
  const m = Math.floor(s / 60)
  const sec = Math.floor(s % 60)
  // « >= » : une heure pile s'affichait « 60 min 0s ».
  if (m >= 60) {
    const h = Math.floor(m / 60)
    return `${h} h ${m % 60} min`
  }
  return m > 0 ? `${m} min ${sec}s` : `${Math.max(1, sec)}s`
}

export function formatDuration(s: number | null | undefined): string {
  if (!positif(s)) return ''
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = Math.floor(s % 60)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return h > 0 ? `${h}:${pad(m)}:${pad(sec)}` : `${m}:${pad(sec)}`
}
