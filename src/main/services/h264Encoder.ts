import { execFile } from 'child_process'

/**
 * Choix de l'encodeur H.264 pour convertir du 1440p / 4K.
 *
 * POURQUOI : en logiciel (libx264), une vidéo 4K à 60 images/s s'encode plus
 * lentement qu'elle ne se lit. Les cartes graphiques savent le faire dix fois
 * plus vite — mais la présence de l'encodeur dans ffmpeg ne prouve rien (pilote
 * absent, carte trop ancienne) : on le vérifie par un essai réel, en 4K.
 */
const CANDIDATS: Array<{ nom: string; args: string[] }> = [
  {
    nom: 'h264_nvenc',
    // -cq seul laisse le débit s'envoler (83 Mbit/s mesurés sur de la 4K60) : plafond à 50.
    args: ['-c:v', 'h264_nvenc', '-preset', 'p5', '-rc', 'vbr', '-cq', '24', '-b:v', '0', '-maxrate', '50M', '-bufsize', '100M', '-pix_fmt', 'yuv420p']
  },
  { nom: 'h264_qsv', args: ['-c:v', 'h264_qsv', '-global_quality', '23', '-maxrate', '50M', '-bufsize', '100M', '-pix_fmt', 'nv12'] },
  {
    nom: 'h264_amf',
    args: ['-c:v', 'h264_amf', '-rc', 'cqp', '-qp_i', '20', '-qp_p', '22', '-pix_fmt', 'yuv420p']
  }
]

/** Repli universel : qualité visuellement transparente, vitesse correcte. */
const LOGICIEL = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-maxrate', '50M', '-bufsize', '100M', '-pix_fmt', 'yuv420p']

let choisi: { nom: string; args: string[] } | null = null
let enCours: Promise<void> | null = null

function essai(ffmpegPath: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(
      ffmpegPath,
      ['-hide_banner', '-nostdin', '-f', 'lavfi', '-i', 'testsrc2=size=3840x2160:rate=60', '-frames:v', '4', ...args, '-f', 'null', '-'],
      { windowsHide: true, timeout: 20_000 },
      (err) => resolve(!err)
    )
  })
}

/** Lance la détection une fois (sans bloquer) ; les appels suivants ne coûtent rien. */
export function detectH264Encoder(ffmpegPath: string, onResult?: (nom: string) => void): Promise<void> {
  if (choisi) return Promise.resolve()
  enCours ??= (async () => {
    for (const c of CANDIDATS) {
      if (await essai(ffmpegPath, c.args)) {
        choisi = c
        break
      }
    }
    choisi ??= { nom: 'libx264', args: LOGICIEL }
    onResult?.(choisi.nom)
  })().finally(() => {
    enCours = null
  })
  return enCours
}

/** Arguments vidéo de l'encodeur retenu (libx264 tant que la détection n'a pas fini). */
export function h264EncoderArgs(): string[] {
  return choisi?.args ?? LOGICIEL
}
