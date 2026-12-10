import { execFile, spawn, type ChildProcess } from 'child_process'
import { unlinkSync, writeFileSync } from 'fs'
import { constants as osConstants, cpus, setPriority } from 'node:os'
import { StringDecoder } from 'node:string_decoder'
import { basename, join, parse } from 'path'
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

export interface CompressOptions {
  videoKbps: number
  /** 0 = pas de piste audio. */
  audioKbps: number
  /** Hauteur réduite ; null = résolution d'origine. */
  scaleHeight: number | null
  fps: number | null
  durationSec: number
  /** Source en 10 bits ou plus : sortie en 10 bits. Absent = 8 bits. */
  dixBits?: boolean
}

/** En dessous de cette durée, couper la vidéo en deux n'apporte rien. */
const PARALLELE_MIN_SEC = 60
/** Sous ce nombre de threads, la machine n'a qu'un CCD : un seul encodeur. */
const PARALLELE_MIN_THREADS = 16

/** Frontière entre les deux moitiés, calée sur une image ; null = un seul encodeur. */
export function frontiereCompression(
  durationSec: number,
  fps: number | null,
  threads: number
): number | null {
  if (durationSec < PARALLELE_MIN_SEC || threads < PARALLELE_MIN_THREADS) return null
  const cadence = fps && fps > 0 ? fps : 30
  return Math.round((durationSec / 2) * cadence) / cadence
}

/**
 * Un masque par moitié des threads, soit un par CCD sur un Ryzen 16 cœurs
 * (vérifié sur le 9950X3D2 : L3 FFFF et FFFF0000). Rien au-delà de 64 threads :
 * un masque Windows ne couvre qu'un seul groupe de processeurs.
 */
export function masquesParCcd(threads: number): [string, string] | null {
  if (threads % 2 !== 0 || threads > 64 || threads < PARALLELE_MIN_THREADS) return null
  const bas = (1n << BigInt(threads / 2)) - 1n
  return [bas.toString(), (bas << BigInt(threads / 2)).toString()]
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
    durationSec: number | null = null,
    systeme: { prioriteHaute?: boolean; masque?: string } = {}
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
    if (systeme.prioriteHaute && child.pid) {
      try {
        setPriority(child.pid, osConstants.priority.PRIORITY_HIGH)
      } catch (e) {
        this.logger?.warn('ffmpeg', `priorité inchangée : ${e instanceof Error ? e.message : 'inconnu'}`)
      }
    }
    // Node ne sait pas régler l'affinité. Le pid et le masque sont des nombres :
    // aucun texte extérieur n'atteint PowerShell. Un échec ne coûte que l'épinglage.
    if (systeme.masque && child.pid && process.platform === 'win32') {
      execFile(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `(Get-Process -Id ${child.pid}).ProcessorAffinity = [IntPtr]${systeme.masque}`
        ],
        { windowsHide: true, timeout: 30_000 },
        (err) => {
          if (err) this.logger?.warn('ffmpeg', `affinité inchangée : ${err.message}`)
        }
      )
    }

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
   * Compression vers un débit donné : AV1 logiciel. Mesuré le 01/11/2026 sur un
   * enregistrement 1440p60 à 3 Mbit/s : VMAF 89,7, contre 85,8 en 1080p et 84,3
   * avec av1_nvenc. En priorité haute, à la demande de l'utilisateur (01/11/2026).
   *
   * SVT-AV1 plafonne à 20 threads sur 32 : un encodeur par CCD, chacun sa moitié
   * de vidéo, décodage par la carte graphique. Mesuré : 65 i/s contre 37. Sans
   * NVDEC, ffmpeg repasse seul au décodage logiciel. L'image est encodée sans le
   * son, puis les moitiés sont recollées et la piste audio encodée en une fois.
   */
  compress(
    id: string,
    input: string,
    output: string,
    opts: CompressOptions,
    handlers: FFmpegHandlers
  ): void {
    const threads = cpus().length
    const frontiere = frontiereCompression(opts.durationSec, opts.fps, threads)
    const masques = frontiere !== null ? masquesParCcd(threads) : null
    const p = parse(output)
    const morceaux =
      frontiere === null
        ? [{ debut: 0, duree: opts.durationSec, coupe: false }]
        : [
            { debut: 0, duree: frontiere, coupe: true },
            { debut: frontiere, duree: opts.durationSec - frontiere, coupe: false }
          ]
    const fichiers = morceaux.map((_, i) => join(p.dir, `${p.name}-p${i}.mp4`))
    const liste = join(p.dir, `${p.name}.txt`)
    const nettoyer = (): void => {
      for (const f of [...fichiers, liste]) {
        try {
          unlinkSync(f)
        } catch {
          /* déjà absent */
        }
      }
    }

    const gop = Math.max(1, Math.round((opts.fps && opts.fps > 0 ? opts.fps : 30) * 5))
    const filtre =
      opts.scaleHeight !== null
        ? `scale=-2:${opts.scaleHeight}:flags=lanczos`
        : 'scale=trunc(iw/2)*2:trunc(ih/2)*2'
    const avancement = morceaux.map(() => ({ ratio: 0, etaSec: null as number | null }))
    /** Part réservée au collage et à l'audio, pour ne pas stagner à 100 %. */
    const PART_IMAGE = 0.98
    const signaler = (): void => {
      const fait = morceaux.reduce((s, m, i) => s + m.duree * avancement[i].ratio, 0)
      const restes = avancement.map((a) => a.etaSec).filter((e): e is number => e !== null)
      handlers.onProgress?.({
        ratio: (fait / opts.durationSec) * PART_IMAGE,
        etaSec: restes.length ? Math.max(...restes) : null
      })
    }

    const coller = (): void => {
      const entrees =
        fichiers.length > 1
          ? ['-f', 'concat', '-safe', '0', '-i', liste]
          : ['-i', fichiers[0]]
      try {
        if (fichiers.length > 1) {
          // Noms générés ici, sans apostrophe, à côté de la liste : aucun chemin à échapper.
          writeFileSync(liste, fichiers.map((f) => `file '${basename(f)}'\n`).join(''))
        }
      } catch (e) {
        nettoyer()
        handlers.onError(`Écriture impossible : ${e instanceof Error ? e.message : 'inconnue'}`)
        return
      }
      const args = ['-y', ...entrees, '-i', input, '-map', '0:v:0', '-map', '1:a:0?', '-c:v', 'copy']
      if (opts.audioKbps > 0) args.push('-c:a', 'aac', '-b:a', `${opts.audioKbps}k`)
      args.push('-movflags', '+faststart', output)
      this.run(
        `${id}:collage`,
        args,
        {
          onDone: () => {
            nettoyer()
            handlers.onDone()
          },
          onError: (message) => {
            nettoyer()
            handlers.onError(message)
          },
          onCancel: () => {
            nettoyer()
            handlers.onCancel?.()
          },
          onProgress: ({ ratio }) =>
            handlers.onProgress?.({
              ratio: PART_IMAGE + (ratio ?? 0) * (1 - PART_IMAGE),
              etaSec: null
            })
        },
        opts.durationSec
      )
    }

    let enCours = morceaux.length
    let erreur: string | null = null
    let annule = false
    const terminer = (): void => {
      if (--enCours > 0) return
      if (erreur !== null) {
        nettoyer()
        handlers.onError(erreur)
      } else if (annule) {
        nettoyer()
        handlers.onCancel?.()
      } else {
        coller()
      }
    }

    morceaux.forEach((m, i) => {
      const args = ['-y', '-hwaccel', 'nvdec']
      if (m.debut > 0) args.push('-ss', String(m.debut))
      if (m.coupe) args.push('-t', String(m.duree))
      args.push(
        '-i',
        input,
        '-map',
        '0:v:0',
        '-an',
        '-vf',
        filtre,
        '-c:v',
        'libsvtav1',
        '-preset',
        '5',
        '-b:v',
        `${opts.videoKbps}k`,
        '-g',
        String(gop),
        '-pix_fmt',
        // 8 bits + matrices de quantification, mesuré le 04/11/2026 sur 2 extraits de
        // 30 s (1440p60, 3 Mbit/s) contre 10 bits : +19 à +24 % d'i/s, VMAF -0,1,
        // XPSNR +0,05 à +0,15 dB, pas plus de banding visible en scène sombre.
        // Une source 10 bits (HDR compris) le reste : la passer en 8 bits l'abîmerait.
        opts.dixBits ? 'yuv420p10le' : 'yuv420p',
        '-svtav1-params',
        'tune=0:lookahead=120:enable-qm=1:qm-min=0',
        fichiers[i]
      )
      this.run(
        `${id}:p${i}`,
        args,
        {
          onDone: () => {
            avancement[i] = { ratio: 1, etaSec: null }
            terminer()
          },
          onError: (message) => {
            // Une moitié perdue rend l'autre inutile : autant libérer le CPU.
            erreur ??= message
            this.kill(id)
            terminer()
          },
          onCancel: () => {
            annule = true
            terminer()
          },
          onProgress: ({ ratio, etaSec }) => {
            avancement[i] = { ratio: ratio ?? avancement[i].ratio, etaSec }
            signaler()
          }
        },
        m.duree,
        { prioriteHaute: true, masque: masques?.[i] }
      )
    })
  }

  /**
   * Annule un traitement. Renvoie false si aucun process ne porte cet id.
   * `onCancel` n'est appelé qu'à la mort EFFECTIVE du process : tant qu'il vit,
   * Windows verrouille son fichier de sortie et le nettoyage échouerait.
   */
  kill(id: string): boolean {
    // Une compression tourne sous plusieurs clés : « id:p0 », « id:p1 », « id:collage ».
    const cles = [...this.children.keys()].filter((k) => k === id || k.startsWith(`${id}:`))
    for (const cle of cles) {
      this.annules.add(cle)
      try {
        this.children.get(cle)?.kill('SIGKILL')
      } catch {
        /* déjà mort */
      }
    }
    return cles.length > 0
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
