/**
 * Politique de codecs, partagée entre le process main (YtDlp) et l'UI.
 *
 * POURQUOI : par défaut YouTube sert de l'AV1/VP9 + Opus. Ces codecs sont
 * refusés par Sony Vegas et Audacity, quel que soit le conteneur (.mp4 ou
 * .webm) — un `--merge-output-format mp4` ne transcode rien, il range.
 * Le profil « compatible » contraint donc le SÉLECTEUR (H.264 + AAC) et impose
 * une extraction audio en MP3 ; le profil « max » laisse yt-dlp choisir la
 * meilleure qualité brute, pour du simple visionnage.
 */

export type MediaProfile = 'compatible' | 'max'
export type AudioFormat = 'mp3' | 'm4a'
/** Conteneur vidéo produit en mode compatible (le mkv reste possible pour Vegas). */
export type VideoContainer = 'mp4' | 'mkv'
export type ActionType = 'video' | 'audio' | 'progressive'

/**
 * Sélecteur vidéo. En mode compatible : H.264 (avc1) + AAC (m4a), avec repli
 * progressif puis repli total pour ne jamais bloquer un site qui n'offre pas
 * de H.264.
 */
export function buildVideoSelector(profile: MediaProfile, height?: number | null): string {
  const cap = height ? `[height<=${height}]` : ''
  if (profile === 'max') return `bestvideo${cap}+bestaudio/best${cap}`
  return (
    `bestvideo[vcodec^=avc1]${cap}+bestaudio[ext=m4a]/` +
    `best[vcodec^=avc1]${cap}/` +
    `bestvideo${cap}+bestaudio/best${cap}`
  )
}

/** Sélecteur audio. En mode compatible on écarte Opus au profit de l'AAC/m4a. */
export function buildAudioSelector(profile: MediaProfile, prefer: 'best' | 'worst' = 'best'): string {
  const base = prefer === 'worst' ? 'worstaudio' : 'bestaudio'
  if (profile === 'max') return `${base}/${prefer}`
  return `${base}[ext=m4a]/${base}/${prefer}`
}

/**
 * Conteneur de fusion (--merge-output-format). En mode max on force mkv :
 * c'est le seul conteneur qui accepte VP9/AV1 + Opus sans réencodage, le choix
 * de l'utilisateur ne s'applique donc qu'au profil compatible.
 * L'audio seul n'est pas fusionné (c'est --audio-format qui décide).
 */
export function mergeFormatFor(
  action: ActionType,
  profile: MediaProfile,
  container: VideoContainer = 'mp4'
): string | undefined {
  if (action === 'audio') return undefined
  return profile === 'max' ? 'mkv' : container
}

/** Extension attendue, pour l'affichage AVANT téléchargement (badge de l'UI). */
export function expectedExt(
  action: ActionType,
  profile: MediaProfile,
  audioFormat: AudioFormat,
  container: VideoContainer = 'mp4'
): string {
  if (action === 'audio') return profile === 'max' ? 'auto' : audioFormat
  return profile === 'max' ? 'mkv' : container
}

/**
 * Un sélecteur ne demande-t-il QUE de l'audio ? Sert de garde-fou côté moteur
 * quand l'appelant ne précise pas le type d'action (ex. deep-link, capture).
 */
export function isAudioOnlySelector(selector: string): boolean {
  return /audio/i.test(selector) && !/video|height|avc1/i.test(selector)
}

/**
 * Type d'un média capté par le navigateur intégré (extension du lien ou
 * content-type de la réponse) : audio pur ou vidéo ?
 */
export function isAudioMediaType(type: string | null | undefined): boolean {
  const t = (type ?? '').toLowerCase()
  return t.startsWith('audio/') || /^(m4a|mp3|ogg|oga|opus|flac|wav|aac)$/.test(t)
}
