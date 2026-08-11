import { spawn, type ChildProcess } from 'child_process'
import { StringDecoder } from 'node:string_decoder'
import type { BinaryManager } from './BinaryManager'
import type { Logger } from './Logger'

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

interface FFmpegHandlers {
  onDone: () => void
  onError: (message: string) => void
}

/** Débit audio commun aux réencodages : sans lui, libopus retombe à 64 kb/s. */
const AUDIO_BITRATE = '192k'

/**
 * Enveloppe ffmpeg pour le post-traitement (conversion MP3, découpe/fondus).
 * Les process enfants sont suivis par id et tués à la fermeture.
 */
export class FFmpeg {
  private children = new Map<string, ChildProcess>()

  constructor(
    private readonly bin: BinaryManager,
    private readonly logger?: Logger
  ) {}

  private run(id: string, args: string[], handlers: FFmpegHandlers): void {
    this.logger?.command('ffmpeg', this.bin.ffmpegPath, args)
    const child = spawn(this.bin.ffmpegPath, args, { windowsHide: true })
    this.children.set(id, child)
    const decoder = new StringDecoder('utf8')
    let tail = ''
    child.stderr.on('data', (d: Buffer) => {
      tail = (tail + (typeof d === 'string' ? d : decoder.write(d))).slice(-4000)
    })
    child.on('error', (err) => {
      this.children.delete(id)
      this.logger?.error('ffmpeg', err.message)
      handlers.onError(err.message)
    })
    child.on('close', (code, signal) => {
      this.children.delete(id)
      if (signal) return
      if (code === 0) {
        this.logger?.info('ffmpeg', `terminé (code 0) — ${args[args.length - 1]}`)
        handlers.onDone()
      } else {
        this.logger?.error('ffmpeg', `code ${code}\n${tail.trim()}`)
        handlers.onError(tail.trim() || `ffmpeg a quitté avec le code ${code}`)
      }
    })
  }

  convertToMp3(id: string, input: string, output: string, handlers: FFmpegHandlers): void {
    this.run(
      id,
      ['-y', '-i', input, '-vn', '-acodec', 'libmp3lame', '-b:a', AUDIO_BITRATE, output],
      handlers
    )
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
    if (wantsFade && dur > 0) {
      const af: string[] = []
      const vf: string[] = []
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
      // Un -vf sur un fichier sans piste vidéo est une décision à l'aveugle :
      // on ne l'ajoute que si l'appelant a constaté une piste vidéo.
      if (opts.hasVideo) args.push('-vf', vf.join(','))
    }

    if (target === 'mp4') {
      // Source AV1/VP9/Opus : on réencode réellement, sinon la découpe hérite
      // des codecs refusés par Vegas.
      args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-c:a', 'aac', '-b:a', AUDIO_BITRATE)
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
    this.run(id, args, handlers)
  }

  kill(id: string): void {
    const c = this.children.get(id)
    if (c) {
      try {
        c.kill('SIGKILL')
      } catch {
        /* déjà mort */
      }
      this.children.delete(id)
    }
  }

  killAll(): void {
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
