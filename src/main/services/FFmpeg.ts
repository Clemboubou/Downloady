import { spawn, type ChildProcess } from 'child_process'
import type { BinaryManager } from './BinaryManager'

export interface TrimOptions {
  start: number
  end: number
  fadeIn: number
  fadeOut: number
}

interface FFmpegHandlers {
  onDone: () => void
  onError: (message: string) => void
}

/**
 * Enveloppe ffmpeg pour le post-traitement (conversion MP3, découpe/fondus).
 * Les process enfants sont suivis par id et tués à la fermeture.
 */
export class FFmpeg {
  private children = new Map<string, ChildProcess>()

  constructor(private readonly bin: BinaryManager) {}

  private run(id: string, args: string[], handlers: FFmpegHandlers): void {
    const child = spawn(this.bin.ffmpegPath, args, { windowsHide: true })
    this.children.set(id, child)
    let tail = ''
    child.stderr.on('data', (d: Buffer) => {
      tail = (tail + d.toString()).slice(-2000)
    })
    child.on('error', (err) => {
      this.children.delete(id)
      handlers.onError(err.message)
    })
    child.on('close', (code, signal) => {
      this.children.delete(id)
      if (signal) return
      if (code === 0) handlers.onDone()
      else handlers.onError(tail.trim() || `ffmpeg a quitté avec le code ${code}`)
    })
  }

  convertToMp3(id: string, input: string, output: string, handlers: FFmpegHandlers): void {
    this.run(
      id,
      ['-y', '-i', input, '-vn', '-acodec', 'libmp3lame', '-b:a', '192k', output],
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
      args.push('-af', af.join(','), '-vf', vf.join(','))
    } else {
      // Découpe rapide sans recodage.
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
