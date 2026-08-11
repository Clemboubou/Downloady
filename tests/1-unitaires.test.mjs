/**
 * TESTS UNITAIRES — une fonction / un petit morceau de code isolé.
 *
 * Aucun binaire n'est lancé : `child_process` est remplacé par des espions
 * (fake-child-process.mjs) qui enregistrent les arguments construits par le code.
 *
 * Les tests décrivent le comportement ATTENDU d'une application correcte.
 * Un test rouge = un bug réel, référencé par son numéro de finding (#Rx / #Jx).
 */
import { test, describe, before, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { build, log } from './helpers.mjs'

let YtDlp, FFmpeg, fake

before(async () => {
  build('src/main/services/YtDlp.ts', 'YtDlp.unit.mjs', true)
  build('src/main/services/FFmpeg.ts', 'FFmpeg.unit.mjs', true)
  ;({ YtDlp } = await import('./.build/YtDlp.unit.mjs'))
  ;({ FFmpeg } = await import('./.build/FFmpeg.unit.mjs'))
  fake = await import('./fake-child-process.mjs')
  log('unitaires.log', '=== Démarrage des tests unitaires ===')
})

beforeEach(() => fake.resetCalls())

/** Doubles minimalistes des dépendances injectées dans YtDlp. */
const binStub = {
  dir: 'C:\\bin',
  ffmpegDir: 'C:\\bin',
  ffmpegPath: 'C:\\bin\\ffmpeg.exe',
  ytdlpPath: 'C:\\bin\\yt-dlp.exe'
}
const settingsStub = { get: () => undefined }

const newYtDlp = () => new YtDlp(binStub, settingsStub)
/** Récupère les arguments du dernier spawn. */
const lastArgs = () => fake.calls.at(-1).args

describe('assertSafeUrl — validation des URL', () => {
  const rejette = async (url, why) => {
    await assert.rejects(() => newYtDlp().analyze(url), undefined, why)
  }

  test('rejette une URL vide', () => rejette('', 'chaîne vide'))
  test('rejette une URL commençant par - (injection d\'option yt-dlp)', () =>
    rejette('--exec=calc.exe', 'argument déguisé en URL'))
  test('rejette un protocole non http(s)', () => rejette('file:///C:/Windows/win.ini', 'file://'))
  test('rejette javascript:', () => rejette('javascript:alert(1)', 'schéma dangereux'))

  test('accepte une URL YouTube normale', async () => {
    fake.setStdoutReply(JSON.stringify({ id: 'abc', title: 'Test', formats: [] }))
    const info = await newYtDlp().analyze('https://www.youtube.com/watch?v=abc')
    assert.equal(info.id, 'abc')
  })
})

describe('Arguments yt-dlp — mode AUDIO SEUL', () => {
  /** Reproduit exactement ce que l'app envoie aujourd'hui (Home.tsx:53 + DownloadQueue.ts:156). */
  const startAudio = () => {
    newYtDlp().start(
      {
        url: 'https://www.youtube.com/watch?v=abc',
        formatSelector: 'bestaudio/best',
        outputTemplate: 'C:\\out\\%(title)s [%(id)s].%(ext)s',
        mergeFormat: undefined // ← l'app ne passe rien pour l'audio
      },
      {}
    )
    return lastArgs()
  }

  test('#R1 — demande une extraction audio (-x / --extract-audio)', () => {
    const args = startAudio()
    log('unitaires.log', `args audio réels : ${args.join(' ')}`)
    assert.ok(
      args.includes('-x') || args.includes('--extract-audio'),
      'aucun post-traitement audio demandé : yt-dlp livre le flux natif Opus/WebM'
    )
  })

  test('#R1 — impose un format audio de sortie (--audio-format)', () => {
    assert.ok(
      startAudio().includes('--audio-format'),
      'aucun conteneur audio imposé : le fichier sort en .webm'
    )
  })

  test('#R1 — le sélecteur de format écarte Opus au profit d\'AAC/m4a', () => {
    const args = startAudio()
    const selector = args[args.indexOf('-f') + 1]
    assert.match(
      selector,
      /m4a|mp4a|aac/,
      `le sélecteur "${selector}" laisse yt-dlp choisir Opus (préféré par défaut sur YouTube)`
    )
  })
})

describe('Arguments yt-dlp — mode VIDÉO', () => {
  const startVideo = (selector = 'bestvideo+bestaudio/best') => {
    newYtDlp().start(
      {
        url: 'https://www.youtube.com/watch?v=abc',
        formatSelector: selector,
        outputTemplate: 'C:\\out\\%(title)s [%(id)s].%(ext)s',
        mergeFormat: 'mp4'
      },
      {}
    )
    return lastArgs()
  }

  test('le conteneur mp4 est bien imposé', () => {
    const args = startVideo()
    assert.ok(args.includes('--merge-output-format'))
    assert.equal(args[args.indexOf('--merge-output-format') + 1], 'mp4')
  })

  test('#R2 — le sélecteur contraint le codec vidéo à H.264 (avc1)', () => {
    const args = startVideo()
    const selector = args[args.indexOf('-f') + 1]
    assert.match(
      selector,
      /avc1|h264/,
      `le sélecteur "${selector}" laisse passer AV1/VP9 : le .mp4 produit est refusé par Vegas`
    )
  })

  test('#R2 — le sélecteur contraint le codec audio à AAC/m4a', () => {
    const selector = startVideo()[startVideo().indexOf('-f') + 1]
    assert.match(selector, /m4a|mp4a|aac/, 'Opus se retrouve muxé dans le .mp4')
  })

  test('#J4 — les avertissements yt-dlp ne sont pas supprimés au téléchargement', () => {
    assert.ok(
      !startVideo().includes('--no-warnings'),
      '--no-warnings masque « ffprobe not found » et « Requested formats are incompatible »'
    )
  })
})

describe('Parsing de la progression', () => {
  test('une ligne DLPROG est décodée correctement', async () => {
    fake.setSpawnScript(['DLPROG;downloading;1024;4096;NA;512.5;7'])
    const vus = []
    await new Promise((resolve) => {
      newYtDlp().start(
        { url: 'https://x.test/v', formatSelector: 'best', outputTemplate: 'o' },
        { onProgress: (p) => vus.push(p), onDone: resolve, onError: resolve }
      )
    })
    assert.deepEqual(vus[0], {
      status: 'downloading',
      downloadedBytes: 1024,
      totalBytes: 4096,
      speed: 512.5,
      eta: 7
    })
  })

  test('total_bytes = NA bascule sur total_bytes_estimate', async () => {
    fake.setSpawnScript(['DLPROG;downloading;100;NA;9999;NA;NA'])
    const vus = []
    await new Promise((resolve) => {
      newYtDlp().start(
        { url: 'https://x.test/v', formatSelector: 'best', outputTemplate: 'o' },
        { onProgress: (p) => vus.push(p), onDone: resolve, onError: resolve }
      )
    })
    assert.equal(vus[0].totalBytes, 9999)
    assert.equal(vus[0].speed, null)
  })

  test('le chemin final est extrait même sans saut de ligne terminal', async () => {
    fake.setSpawnScript(['DLFILE;C:\\out\\video.mp4'])
    let recu = null
    await new Promise((resolve) => {
      newYtDlp().start(
        { url: 'https://x.test/v', formatSelector: 'best', outputTemplate: 'o' },
        { onFilePath: (p) => (recu = p), onDone: resolve, onError: resolve }
      )
    })
    assert.equal(recu, 'C:\\out\\video.mp4')
  })

  test('un code de sortie non nul déclenche onError, pas onDone', async () => {
    fake.setSpawnScript([], 1)
    const evts = []
    await new Promise((resolve) => {
      newYtDlp().start(
        { url: 'https://x.test/v', formatSelector: 'best', outputTemplate: 'o' },
        {
          onDone: () => {
            evts.push('done')
            resolve()
          },
          onError: () => {
            evts.push('error')
            resolve()
          }
        }
      )
    })
    assert.deepEqual(evts, ['error'])
  })
})

describe('Arguments ffmpeg', () => {
  const newFFmpeg = () => new FFmpeg(binStub)

  test('la conversion MP3 réencode réellement (pas de -c copy)', () => {
    newFFmpeg().convertToMp3('id', 'in.webm', 'out.mp3', { onDone() {}, onError() {} })
    const args = lastArgs()
    log('unitaires.log', `args convertToMp3 : ${args.join(' ')}`)
    assert.ok(args.includes('libmp3lame'), 'doit encoder en MP3')
    assert.ok(!args.includes('copy'), 'un -c copy produirait de l\'Opus dans un .mp3')
  })

  test('#J5 — la découpe avec fondu fixe un débit audio', () => {
    newFFmpeg().trim(
      'id',
      'in.webm',
      'out.webm',
      { start: 0, end: 10, fadeIn: 1, fadeOut: 1 },
      { onDone() {}, onError() {} }
    )
    assert.ok(
      lastArgs().includes('-b:a'),
      'sans -b:a, libopus retombe à 64 kb/s : perte de qualité silencieuse à chaque découpe'
    )
  })

  test('#J6 — pas de filtre vidéo sur un média sans piste vidéo', () => {
    // L'app ne sonde jamais le fichier (ffprobe absent) : elle pousse -vf à l'aveugle.
    newFFmpeg().trim(
      'id',
      'audio-seul.webm',
      'out.webm',
      { start: 0, end: 10, fadeIn: 1, fadeOut: 0 },
      { onDone() {}, onError() {} }
    )
    assert.ok(
      !lastArgs().includes('-vf'),
      '-vf appliqué à un fichier audio-seul (ignoré par ffmpeg, mais révèle la décision à l\'aveugle)'
    )
  })
})
