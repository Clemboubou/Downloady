/**
 * Calcul d'une compression vers une taille visée. Module pur, partagé : la
 * fenêtre annonce le résultat avant le lancement, le main décide pour de bon.
 */

export interface CompressSource {
  durationSec: number
  width: number
  height: number
  fps: number | null
  hasAudio: boolean
}

export interface CompressPlan {
  videoKbps: number
  /** 0 = pas de piste audio. */
  audioKbps: number
  /** Hauteur de sortie ; égale à la source si l'image n'est pas réduite. */
  height: number
  /** Réduction à appliquer ; null = résolution d'origine. */
  scaleHeight: number | null
}

export const COMPRESS_MIN_BYTES = 1_000_000

/** Marge pour le conteneur et l'écart du débit réel : la taille visée est un plafond. */
const MARGE = 0.97
const AUDIO_KBPS = 160
const AUDIO_KBPS_BAS = 96
/** Sous ce débit total, 160 kbit/s d'audio prendrait trop à l'image. */
const SEUIL_AUDIO_BAS_KBPS = 1000
/** En dessous, l'image n'a plus rien d'exploitable : mieux vaut refuser. */
const VIDEO_MIN_KBPS = 100
/**
 * Bits par pixel sous lesquels l'image est réduite. Mesuré en VMAF le 01/11/2026
 * sur un enregistrement 60 i/s : garder la résolution l'emporte à 1,3 Mbit/s en
 * 1440p (0,0059) et à 550 kbit/s en 1080p (0,0044). Rien de mesuré plus bas.
 */
const BPP_MIN = 0.004
const PALIERS = [2160, 1440, 1080, 720, 480, 360]

/** null = taille visée trop petite pour cette durée. */
export function planCompression(src: CompressSource, targetBytes: number): CompressPlan | null {
  if (!(src.durationSec > 0) || !(targetBytes > 0)) return null
  const totalKbps = ((targetBytes * 8) / src.durationSec / 1000) * MARGE
  const audioKbps = !src.hasAudio ? 0 : totalKbps < SEUIL_AUDIO_BAS_KBPS ? AUDIO_KBPS_BAS : AUDIO_KBPS
  const videoKbps = Math.floor(totalKbps - audioKbps)
  if (videoKbps < VIDEO_MIN_KBPS) return null

  const fps = src.fps && src.fps > 0 ? src.fps : 30
  const bpp = (h: number): number =>
    (videoKbps * 1000) / (((src.width * h) / src.height) * h * fps)
  // Résolution d'origine, puis chaque palier inférieur, jusqu'au premier qui tient.
  const candidats = [src.height, ...PALIERS.filter((h) => h < src.height)]
  const height = candidats.find((h) => bpp(h) >= BPP_MIN) ?? candidats[candidats.length - 1]
  return { videoKbps, audioKbps, height, scaleHeight: height === src.height ? null : height }
}
