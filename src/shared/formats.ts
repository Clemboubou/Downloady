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

/** Hauteur maximale servie en H.264 par YouTube et la plupart des sites. */
export const H264_MAX_HEIGHT = 1080

/**
 * Faut-il convertir en H.264 après téléchargement ? Oui quand le profil
 * « compatible » demande EXPLICITEMENT plus que 1080p : ces définitions
 * n'existent qu'en VP9/AV1, refusés par les logiciels de montage.
 */
export function needsH264Transcode(profile: MediaProfile, height?: number | null): boolean {
  return profile === 'compatible' && !!height && height > H264_MAX_HEIGHT
}

/**
 * Sélecteur vidéo. En mode compatible : H.264 (avc1) + AAC (m4a), avec repli
 * progressif puis repli total pour ne jamais bloquer un site qui n'offre pas
 * de H.264.
 */
export function buildVideoSelector(profile: MediaProfile, height?: number | null): string {
  const cap = height ? `[height<=${height}]` : ''
  if (profile === 'max') return `bestvideo${cap}+bestaudio/best${cap}`
  if (needsH264Transcode(profile, height)) {
    // Au-dessus de 1080p il n'existe pas de H.264 : on prend le flux VP9/AV1
    // (SDR d'abord, un HDR 10 bits ressort délavé une fois converti en 8 bits),
    // que le moteur convertit ensuite. Repli sur le chemin H.264 habituel.
    const haut = `bestvideo${cap}[height>${H264_MAX_HEIGHT}]`
    return (
      `${haut}[dynamic_range=SDR]+bestaudio[ext=m4a]/` +
      `${haut}+bestaudio[ext=m4a]/` +
      `${haut}+bestaudio/` +
      buildVideoSelector(profile, H264_MAX_HEIGHT)
    )
  }
  // Le H.264 s'annonce « avc1… » (YouTube, Twitch VOD) ou « h264 » (TikTok).
  const h264 = `[vcodec~='^(avc|h264)']`
  return (
    `bestvideo${h264}${cap}+bestaudio[ext=m4a]/` +
    `best${h264}${cap}/` +
    `bestvideo${cap}+bestaudio/best${cap}`
  )
}

/** Le codec vidéo annoncé par le site est-il du H.264 ? */
export function isH264Codec(vcodec: string | null | undefined): boolean {
  return !!vcodec && /^(avc|h264)/i.test(vcodec)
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
 * Le conteneur accepte-t-il une pochette intégrée (--embed-thumbnail) ?
 *
 * POURQUOI une liste fermée : sur un conteneur non géré (wav, webm), yt-dlp
 * lève une erreur de post-traitement et le téléchargement entier passe en
 * échec alors que le fichier est bon. Dans le doute (« auto », inconnu), non.
 */
export function supportsEmbeddedThumbnail(ext: string | null | undefined): boolean {
  return /^(mp4|mkv|m4a|mp3)$/.test((ext ?? '').toLowerCase())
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
