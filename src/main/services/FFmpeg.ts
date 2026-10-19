import { spawn, type ChildProcess } from 'child_process'
import { StringDecoder } from 'node:string_decoder'
import type { BinaryManager } from './BinaryManager'
import type { Logger } from './Logger'
import type { ConvertTarget } from '../../shared/ipc'

/** Conteneur visé par une découpe. 'copy' = garder les flux d'origine. */
export type TrimTarget = 'mp4' | 'mp3' | 'copy'

export interface TrimOptions {
  start: number
  end: number
  fadeIn: number
  fadeOut: number
  /** Le média a-t-il une piste vidéo ? Évite un -vf sur un fichier audio seul. */
  hasVideo?: boolean
  /** Conteneur de sortie imposé (R7) : une source WebM/Opus doit ressortir exploitable. */
  target?: TrimTarget
}

export interface ConvertOptions {
  target: ConvertTarget
  /** Flux vidéo déjà en H.264 lisible par Vegas : recopié tel quel (mp4 seulement). */
  copyVideo?: boolean
  /** Flux audio déjà en AAC : recopié tel quel (mp4 et m4a). */
  copyAudio?: boolean
  /** Durée de la source, pour convertir la position de ffmpeg en pourcentage. */
  durationSec?: number | null
}

export interface FFmpegProgress {
  /** Avancement 0–1 ; null quand la durée totale est inconnue. */
  ratio: number | null
  /** Temps restant estimé en secondes ; null si incalculable. */
  etaSec: number | null
}

export interface FFmpegHandlers {
  onDone: () => void
  onError: (message: string) => void
  /** Appelé à chaque bloc de progression (~2 fois par seconde), même sans durée connue. */
  onProgress?: (p: FFmpegProgress) => void
  /** Appelé une fois le process réellement mort après un kill(id). */
  onCancel?: () => void
}

/** Débit audio commun aux réencodages : sans lui, libopus retombe à 64 kb/s. */
const AUDIO_BITRATE = '192k'

/** Réencodage H.264 lisible par Sony Vegas (8 bits 4:2:0, dimensions paires). */
const X264_ARGS = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p']

/**
 * Traduit la fin de stderr en message lisible.
 *
 * POURQUOI : l'interface affichait les 300 derniers caractères bruts de ffmpeg
 * (anglais, chemins, options) — illisible pour savoir quoi faire.
 */
function messageErreur(code: number | null, tail: string): string {
  const connus: Array<[RegExp, string]> = [
    [/No such file or directory/i, 'Fichier source introuvable'],
    [/Permission denied/i, 'Accès refusé : le fichier est peut-être ouvert dans un autre programme'],
    [/No space left on device/i, 'Espace disque insuffisant'],
    [/Invalid data found when processing input/i, 'Fichier source illisible ou corrompu'],
    [
      /does not contain any stream|matches no streams|Stream map .* matches no/i,
      'Aucune piste exploitable dans ce fichier'
    ],
    [/Unknown encoder|Encoder .* not found/i, 'Encodeur indisponible dans cette version de ffmpeg']
  ]
  for (const [motif, message] of connus) if (motif.test(tail)) return message
  const derniere = tail.trim().split(/\r?\n/).pop()?.trim() ?? ''
  const base = `Le traitement a échoué (ffmpeg, code ${code ?? 'inconnu'})`
  return derniere ? `${base} : ${derniere}` : base
}

/**
 * Enveloppe ffmpeg pour le post-traitement (conversion, découpe/fondus).
 * Les process enfants sont suivis par id et tués à la fermeture.
 */
export class FFmpeg {
  private children = new Map<string, ChildProcess>()
  /** Ids tués volontairement : leur fermeture est une annulation, pas un échec. */
  private annules = new Set<string>()
  /** Tués à la fermeture de l'app : plus aucun rappel (la base se ferme). */
  private abandonnes = new Set<string>()

  constructor(
    private readonly bin: BinaryManager,
    private readonly logger?: Logger
  ) {}

  private run(
    id: string,
    args: string[],
    handlers: FFmpegHandlers,
    durationSec: number | null = null
  ): void {
    // -progress pipe:1 : avancement lisible par machine sur stdout (clé=valeur),
    // au lieu de deviner depuis les statistiques de stderr (-nostats les coupe).
    // -nostdin : ffmpeg lit le clavier par défaut et peut se figer sans console.
    const complet = ['-hide_banner', '-nostdin', '-nostats', '-progress', 'pipe:1', ...args]
    this.logger?.command('ffmpeg', this.bin.ffmpegPath, complet)

    // Sur un binaire absent, Node émet 'error' PUIS 'close' : sans ce verrou
    // l'appelant recevait deux fois la fin du même traitement.
    let termine = false
    const echec = (message: string): void => {
      if (termine) return
      termine = true
      this.children.delete(id)
      this.annules.delete(id)
      if (!this.abandonnes.has(id)) handlers.onError(message)
    }

    let child: ChildProcess
    try {
      child = spawn(this.bin.ffmpegPath, complet, { windowsHide: true })
    } catch (e) {
      this.logger?.error('ffmpeg', e instanceof Error ? e.message : String(e))
      echec('Impossible de lancer ffmpeg')
      return
    }
    this.children.set(id, child)

    const errDecoder = new StringDecoder('utf8')
    let tail = ''
    child.stderr?.on('data', (d: Buffer | string) => {
      tail = (tail + (typeof d === 'string' ? d : errDecoder.write(d))).slice(-4000)
    })

    // Blocs « clé=valeur » terminés par une ligne progress=continue|end.
    const outDecoder = new StringDecoder('utf8')
    let reste = ''
    let position: number | null = null
    let vitesse: number | null = null
    child.stdout?.on('data', (d: Buffer | string) => {
      reste += typeof d === 'string' ? d : outDecoder.write(d)
      const lignes = reste.split(/\r?\n/)
      reste = lignes.pop() ?? ''
      for (const ligne of lignes) {
        const egal = ligne.indexOf('=')
        if (egal === -1) continue
        const cle = ligne.slice(0, egal).trim()
        const valeur = ligne.slice(egal + 1).trim()
        if (cle === 'out_time_us' || cle === 'out_time_ms') {
          // Les deux clés sont en MICROsecondes (out_time_ms est mal nommée) ;
          // elles valent « N/A » tant qu'aucune image n'est sortie.
          const n = Number(valeur)
          if (Number.isFinite(n) && n >= 0) position = n / 1e6
        } else if (cle === 'speed') {
          const v = parseFloat(valeur)
          vitesse = Number.isFinite(v) && v > 0 ? v : null
        } else if (cle === 'progress') {
          if (termine || this.abandonnes.has(id) || this.annules.has(id)) continue
          const connu = durationSec !== null && durationSec > 0 && position !== null
          const ratio = connu ? Math.min(1, position! / durationSec!) : null
          const etaSec =
            connu && vitesse !== null ? Math.max(0, (durationSec! - position!) / vitesse) : null
          handlers.onProgress?.({ ratio, etaSec })
        }
      }
    })

    child.on('error', (err) => {
      this.logger?.error('ffmpeg', err.message)
      echec(
        (err as NodeJS.ErrnoException).code === 'ENOENT'
          ? 'ffmpeg est introuvable : relancez l’installation des composants'
          : `Impossible de lancer ffmpeg : ${err.message}`
      )
    })
    child.on('close', (code, signal) => {
      if (termine) return
      if (this.abandonnes.has(id)) {
        termine = true
        return
      }
      if (this.annules.has(id)) {
        termine = true
        this.children.delete(id)
        this.annules.delete(id)
        this.logger?.info('ffmpeg', `annulé — ${args[args.length - 1]}`)
        handlers.onCancel?.()
        return
      }
      if (code === 0) {
        termine = true
        this.children.delete(id)
        this.logger?.info('ffmpeg', `terminé (code 0) — ${args[args.length - 1]}`)
        handlers.onDone()
        return
      }
      this.logger?.error('ffmpeg', `code ${code} signal ${signal ?? '-'}\n${tail.trim()}`)
      // Tué de l'extérieur (gestionnaire des tâches…) : avant, la ligne restait
      // indéfiniment « en cours ».
      echec(signal ? 'ffmpeg a été interrompu' : messageErreur(code, tail))
    })
  }

  /**
   * Conversion vers un format de montage. Les flux déjà au bon codec sont
   * recopiés (opts.copyVideo / copyAudio) : instantané et sans perte.
   */
  convert(
    id: string,
    input: string,
    output: string,
    opts: ConvertOptions,
    handlers: FFmpegHandlers
  ): void {
    const args = ['-y', '-i', input]
    if (opts.target === 'mp4') {
      // Une seule piste vidéo et une seule piste audio : les sous-titres et
      // pistes de données d'un MKV/WebM n'ont pas d'équivalent accepté en MP4.
      args.push('-map', '0:v:0', '-map', '0:a:0?')
      if (opts.copyVideo) args.push('-c:v', 'copy')
      // libx264 en 4:2:0 refuse les dimensions impaires (fréquentes en VP9).
      else args.push(...X264_ARGS, '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2')
      if (opts.copyAudio) args.push('-c:a', 'copy')
      else args.push('-c:a', 'aac', '-b:a', AUDIO_BITRATE)
      args.push('-movflags', '+faststart')
    } else if (opts.target === 'm4a') {
      args.push('-vn')
      if (opts.copyAudio) args.push('-c:a', 'copy')
      else args.push('-c:a', 'aac', '-b:a', AUDIO_BITRATE)
      args.push('-movflags', '+faststart')
    } else if (opts.target === 'wav') {
      // PCM 16 bits : le seul WAV lu partout (Vegas, Audacity) sans réglage.
      args.push('-vn', '-c:a', 'pcm_s16le')
    } else {
      // MP3 : toujours réencodé — un -c copy mettrait de l'Opus dans un .mp3.
      args.push('-vn', '-c:a', 'libmp3lame', '-b:a', AUDIO_BITRATE)
    }
    args.push(output)
    this.run(id, args, handlers, opts.durationSec ?? null)
  }

  convertToMp3(id: string, input: string, output: string, handlers: FFmpegHandlers): void {
    this.convert(id, input, output, { target: 'mp3' }, handlers)
  }

  trim(
    id: string,
    input: string,
    output: string,
    opts: TrimOptions,
    handlers: FFmpegHandlers
  ): void {
    const dur = Math.max(0, opts.end - opts.start)
    const target = opts.target ?? 'copy'
    const args = ['-y', '-ss', String(opts.start), '-i', input]
    if (dur > 0) args.push('-t', String(dur))

    const wantsFade = opts.fadeIn > 0 || opts.fadeOut > 0
    const vf: string[] = []
    if (wantsFade && dur > 0) {
      const af: string[] = []
      if (opts.fadeIn > 0) {
        af.push(`afade=t=in:st=0:d=${opts.fadeIn}`)
        vf.push(`fade=t=in:st=0:d=${opts.fadeIn}`)
      }
      if (opts.fadeOut > 0) {
        const st = Math.max(0, dur - opts.fadeOut)
        af.push(`afade=t=out:st=${st}:d=${opts.fadeOut}`)
        vf.push(`fade=t=out:st=${st}:d=${opts.fadeOut}`)
      }
      // Recodage nécessaire pour appliquer les fondus.
      args.push('-af', af.join(','))
    }
    // libx264 en 4:2:0 refuse les dimensions impaires (fréquentes en VP9).
    if (target === 'mp4') vf.push('scale=trunc(iw/2)*2:trunc(ih/2)*2')
    // Un -vf sur un fichier sans piste vidéo est une décision à l'aveugle :
    // on ne l'ajoute que si l'appelant a constaté une piste vidéo.
    if (opts.hasVideo && vf.length > 0) args.push('-vf', vf.join(','))

    if (target === 'mp4') {
      // Source AV1/VP9/Opus : on réencode réellement, sinon la découpe hérite
      // des codecs refusés par Vegas.
      args.push(...X264_ARGS, '-c:a', 'aac', '-b:a', AUDIO_BITRATE)
    } else if (target === 'mp3') {
      args.push('-vn', '-c:a', 'libmp3lame', '-b:a', AUDIO_BITRATE)
    } else if (wantsFade && dur > 0) {
      // Réencodage imposé par les fondus : fixer le débit, faute de quoi
      // libopus retombe silencieusement à 64 kb/s.
      args.push('-b:a', AUDIO_BITRATE)
    } else {
      // Découpe rapide sans recodage (conteneur et codecs inchangés).
      args.push('-c', 'copy')
    }

    args.push('-avoid_negative_ts', 'make_zero', output)
    this.run(id, args, handlers, dur > 0 ? dur : null)
  }

  /**
   * Annule un traitement. Renvoie false si aucun process ne porte cet id.
   * `onCancel` n'est appelé qu'à la mort EFFECTIVE du process : tant qu'il vit,
   * Windows verrouille son fichier de sortie et le nettoyage échouerait.
   */
  kill(id: string): boolean {
    const c = this.children.get(id)
    if (!c) return false
    this.annules.add(id)
    try {
      c.kill('SIGKILL')
    } catch {
      /* déjà mort */
    }
    return true
  }

  killAll(): void {
    for (const id of this.children.keys()) this.abandonnes.add(id)
    for (const c of this.children.values()) {
      try {
        c.kill('SIGKILL')
      } catch {
        /* ignore */
      }
    }
    this.children.clear()
  }
}
