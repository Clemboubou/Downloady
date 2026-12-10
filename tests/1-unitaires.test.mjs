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
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { build, log, TMP_DIR } from './helpers.mjs'

let buildVideoSelector, isH264Codec, parseTimecode, buildSection, asDownloadRequest, YtDlp, FFmpeg, BinaryManager, MediaEditor, planCompression, frontiereCompression, masquesParCcd, fake

before(async () => {
  build('src/shared/formats.ts', 'formats.unit.mjs')
  ;({ buildVideoSelector, isH264Codec } = await import('./.build/formats.unit.mjs'))
  build('src/shared/section.ts', 'section.unit.mjs')
  ;({ parseTimecode, buildSection } = await import('./.build/section.unit.mjs'))
  build('src/main/services/ipcValidation.ts', 'ipcValidation.unit.mjs')
  ;({ asDownloadRequest } = await import('./.build/ipcValidation.unit.mjs'))
  build('src/shared/compress.ts', 'compress.unit.mjs')
  ;({ planCompression } = await import('./.build/compress.unit.mjs'))
  build('src/main/services/MediaEditor.ts', 'MediaEditor.unit.mjs', true)
  ;({ MediaEditor } = await import('./.build/MediaEditor.unit.mjs'))
  build('src/main/services/YtDlp.ts', 'YtDlp.unit.mjs', true)
  build('src/main/services/FFmpeg.ts', 'FFmpeg.unit.mjs', true)
  build('src/main/services/BinaryManager.ts', 'BinaryManager.unit.mjs', true, true)
  ;({ YtDlp } = await import('./.build/YtDlp.unit.mjs'))
  ;({ FFmpeg, frontiereCompression, masquesParCcd } = await import('./.build/FFmpeg.unit.mjs'))
  ;({ BinaryManager } = await import('./.build/BinaryManager.unit.mjs'))
  fake = await import('./fake-child-process.mjs')
  log('unitaires.log', '=== Démarrage des tests unitaires ===')
})

beforeEach(() => fake.resetCalls())

/** Doubles minimalistes des dépendances injectées dans YtDlp. */
const binStub = {
  dir: 'C:\\bin',
  ffmpegDir: 'C:\\bin',
  ffmpegPath: 'C:\\bin\\ffmpeg.exe',
  ytdlpPath: 'C:\\bin\\yt-dlp.exe',
  acquireYtdlp: () => () => {}
}
const settingsStub = { get: () => undefined }

const newYtDlp = () => new YtDlp(binStub, settingsStub)
/** Récupère les arguments du dernier spawn. */
const lastArgs = () => fake.calls.at(-1).args

describe('yt-dlp mort au démarrage (exe changé ou abîmé)', () => {
  const PILE =
    "zlib.error: Error -3 while decompressing data: incorrect header check\n[PYI-9700:ERROR] Failed to execute script '__main__' due to unhandled exception!\n"
  const VARIANTE = 'ERROR: Error -3 while decompressing data: incorrect header check\n'
  const OK = JSON.stringify({ id: 'abc', title: 'Test', formats: [] })
  const compteur = () => {
    const etat = { actifs: 0, reparations: 0 }
    return {
      etat,
      bin: {
        ...binStub,
        acquireYtdlp: () => {
          etat.actifs += 1
          return () => (etat.actifs -= 1)
        },
        updateYtdlp: async () => {
          etat.reparations += 1
          return '2026.10.26'
        }
      }
    }
  }

  test('répare yt-dlp et réessaie une fois, de façon invisible', async () => {
    const { etat, bin } = compteur()
    fake.setStdoutReply(OK)
    fake.setExecErrors([PILE])
    const info = await new YtDlp(bin, settingsStub).analyze('https://www.youtube.com/watch?v=abc')
    assert.equal(info.id, 'abc')
    assert.equal(etat.reparations, 1)
    assert.equal(etat.actifs, 0, 'yt-dlp doit être libéré, sinon sa mise à jour reste bloquée')
  })

  test('deux échecs : message clair, jamais la pile Python', async () => {
    const { etat, bin } = compteur()
    fake.setExecErrors([VARIANTE, PILE])
    await assert.rejects(
      () => new YtDlp(bin, settingsStub).analyze('https://www.youtube.com/watch?v=abc'),
      (e) => e.kind === 'crash' && e.message.startsWith('yt-dlp n’a pas pu démarrer')
    )
    assert.equal(etat.reparations, 1)
    assert.equal(etat.actifs, 0)
  })

  test('un téléchargement tient yt-dlp jusqu’à sa mort effective', async () => {
    const { etat, bin } = compteur()
    const run = new YtDlp(bin, settingsStub).start(
      {
        url: 'https://www.youtube.com/watch?v=abc',
        formatSelector: 'bestaudio/best',
        outputTemplate: 'C:\\out\\%(title)s.%(ext)s'
      },
      {}
    )
    assert.equal(etat.actifs, 1)
    await run.closed
    await new Promise((r) => setImmediate(r))
    assert.equal(etat.actifs, 0)
  })
})

describe('BinaryManager — remplacement de yt-dlp', () => {
  let mgr, dossier, exe
  const staged = () => {
    const path = join(dossier, 'bin', 'yt-dlp.new.exe')
    writeFileSync(path, 'nouveau')
    mgr.stagedYtdlp = { path, version: '2', sha256: 'x' }
    return path
  }

  beforeEach(() => {
    dossier = mkdtempSync(join(TMP_DIR, 'bin-'))
    mkdirSync(join(dossier, 'bin'))
    globalThis.__fakeUserData = dossier
    mgr = new BinaryManager()
    exe = mgr.ytdlpPath
    writeFileSync(exe, 'ancien')
  })

  test('sans process en cours : remplacé tout de suite, sans reste', async () => {
    const neuf = staged()
    await mgr.commitStagedYtdlp()
    assert.equal(readFileSync(exe, 'utf8'), 'nouveau')
    assert.deepEqual(readdirSync(join(dossier, 'bin')), ['yt-dlp.exe'])
    assert.equal(existsSync(neuf), false)
  })

  test('jamais pendant qu’un process tourne : attend la DERNIÈRE libération', async () => {
    const a = mgr.acquireYtdlp()
    const b = mgr.acquireYtdlp()
    staged()
    await mgr.commitStagedYtdlp()
    assert.equal(readFileSync(exe, 'utf8'), 'ancien')
    a()
    a() // une double libération ne doit pas compter deux fois
    await new Promise((r) => setImmediate(r))
    assert.equal(readFileSync(exe, 'utf8'), 'ancien')
    b()
    await new Promise((r) => setImmediate(r))
    assert.equal(readFileSync(exe, 'utf8'), 'nouveau')
    assert.equal(mgr.stagedYtdlp, null)
  })
})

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

describe('Sélecteur H.264 selon les sites', () => {
  test('le H.264 annoncé « h264 » (TikTok) est reconnu comme « avc1 » (YouTube)', () => {
    assert.ok(isH264Codec('avc1.64001F'))
    assert.ok(isH264Codec('h264'))
    assert.ok(!isH264Codec('h265'))
    assert.ok(!isH264Codec('bytevc1'))
    assert.ok(!isH264Codec('unknown'))
    assert.ok(!isH264Codec(null))
  })

  test('le profil compatible filtre « avc » et « h264 », pas seulement « avc1 »', () => {
    assert.match(buildVideoSelector('compatible'), /\[vcodec~='\^\(avc\|h264\)'\]/)
  })

  test('sans hauteur choisie, le sélecteur ne contient aucune borne de hauteur', () => {
    // YtDlp.applyCodecPolicy relit « height<=N » comme le choix de l'utilisateur :
    // une borne ajoutée ici plafonnerait tous les Shorts verticaux à 854p.
    assert.doesNotMatch(buildVideoSelector('compatible'), /height/)
  })
})

describe('Extrait d’un média (VOD Twitch)', () => {
  const startSection = (section) => {
    newYtDlp().start(
      {
        url: 'https://www.twitch.tv/videos/2918964242',
        formatSelector: 'best[vcodec^=avc1]',
        outputTemplate: 'C:\out\%(title)s [%(id)s].%(ext)s',
        mergeFormat: 'mp4',
        section
      },
      {}
    )
    return lastArgs()
  }

  test('un extrait devient --download-sections *début-fin, sans réencodage', () => {
    const args = startSection('3600-5400')
    assert.equal(args[args.indexOf('--download-sections') + 1], '*3600-5400')
    assert.ok(!args.includes('--force-keyframes-at-cuts'))
  })

  test('sans extrait : média entier', () => {
    assert.ok(!startSection(null).includes('--download-sections'))
  })

  test('un extrait mal formé n’arrive jamais à yt-dlp', () => {
    assert.ok(!startSection('--exec calc').includes('--download-sections'))
  })

  test('saisie : secondes, mm:ss, h:mm:ss et 1h02m03s', () => {
    assert.equal(parseTimecode('90'), 90)
    assert.equal(parseTimecode('1:30'), 90)
    assert.equal(parseTimecode('1:02:03'), 3723)
    assert.equal(parseTimecode('1h02m03s'), 3723)
    assert.equal(parseTimecode('abc'), null)
    assert.equal(parseTimecode('1:2:3:4'), null)
  })

  test('fin vide = jusqu’à la fin, début vide = depuis le début', () => {
    assert.equal(buildSection('', '', 7726), null)
    assert.equal(buildSection('1:00:00', '', 7726), '3600-7726')
    assert.equal(buildSection('', '10:00', 7726), '0-600')
  })

  test('fin avant début, début hors durée ou texte illisible : refusé', () => {
    assert.equal(buildSection('10:00', '5:00', 7726), undefined)
    assert.equal(buildSection('3:00:00', '', 7726), undefined)
    assert.equal(buildSection('x', '', 7726), undefined)
  })

  test('la requête de l’interface valide l’extrait', () => {
    const req = (section) =>
      asDownloadRequest({
        url: 'https://www.twitch.tv/videos/1',
        title: 't',
        thumbnail: null,
        formatSelector: 'best',
        ext: 'mp4',
        actionType: 'video',
        subtitleLang: null,
        section
      })
    assert.equal(req('60-120.5').section, '60-120.5')
    assert.equal(req(undefined).section, null)
    assert.equal(req('120-60'), null)
    assert.equal(req('-o x'), null)
    assert.equal(req('0:10-0:20'), null)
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

describe('Compression', () => {
  const SOURCE = { durationSec: 2412, width: 2560, height: 1440, fps: 60, hasAudio: true }

  test('1 Go sur 40 min en 1440p60 : résolution gardée, sous la taille visée', () => {
    const plan = planCompression(SOURCE, 1e9)
    assert.equal(plan.scaleHeight, null)
    assert.equal(plan.audioKbps, 160)
    const octets = ((plan.videoKbps + plan.audioKbps) * 1000 * SOURCE.durationSec) / 8
    assert.ok(octets < 1e9, `${octets} octets prévus`)
  })

  test('un débit trop bas pour la résolution la réduit', () => {
    const plan = planCompression({ ...SOURCE, durationSec: 300 }, 25e6)
    assert.ok(plan.scaleHeight !== null && plan.scaleHeight < 1440)
    assert.equal(plan.height, plan.scaleHeight)
  })

  test('une taille impossible est refusée', () => {
    assert.equal(planCompression(SOURCE, 10e6), null)
    assert.equal(planCompression({ ...SOURCE, durationSec: 0 }, 1e9), null)
  })

  test('un fichier trop gros est réencodé plus bas, puis livré sans fichier temporaire', async () => {
    const dir = mkdtempSync(join(TMP_DIR, 'compress-'))
    const entree = join(dir, 'source.mp4')
    writeFileSync(entree, Buffer.alloc(5_000_000))
    const lignes = new Map([
      ['src', { id: 'src', url: 'file:///x', title: 'x', status: 'completed', filePath: entree }]
    ])
    const db = {
      get: (id) => lignes.get(id) ?? null,
      insert: (i) => lignes.set(i.id, i),
      updateProgress() {},
      setCompleted: (id, filePath) =>
        lignes.set(id, { ...lignes.get(id), status: 'completed', filePath }),
      setStatus: (id, status, errorMessage) =>
        lignes.set(id, { ...lignes.get(id), status, errorMessage }),
      remove: (id) => lignes.delete(id)
    }
    const debits = []
    const tailles = [2_000_000, 900_000]
    const ffmpeg = {
      compress(_id, _in, sortie, opts, fin) {
        debits.push(opts.videoKbps)
        writeFileSync(sortie, Buffer.alloc(tailles[debits.length - 1]))
        fin.onDone()
      }
    }
    const editeur = new MediaEditor(db, ffmpeg, {}, () => {})
    editeur.sonder = async () => ({
      infos: { vcodec: 'hevc', acodec: 'aac', width: 1920, height: 1080, fps: 30, durationSec: 10 },
      pixFmt: 'yuv420p'
    })

    const ligne = await editeur.compress('src', 1_000_000)

    assert.equal(debits.length, 2)
    assert.ok(debits[1] < debits[0] * 0.5, `débits : ${debits.join(', ')}`)
    const fini = lignes.get(ligne.id)
    assert.equal(fini.status, 'completed')
    assert.equal(readFileSync(fini.filePath).length, 900_000)
    assert.deepEqual(readdirSync(dir).sort(), ['source.mp4', 'source_compresse.mp4'])
  })

  test('sans audio, tout le débit va à l’image', () => {
    assert.equal(planCompression({ ...SOURCE, hasAudio: false }, 1e9).audioKbps, 0)
  })

  test('arguments ffmpeg : AV1 au débit prévu, NVDEC, image sans le son', () => {
    new FFmpeg(binStub).compress(
      'id',
      'in.mp4',
      'out.mp4',
      { videoKbps: 2950, audioKbps: 160, scaleHeight: 720, fps: 60, durationSec: 2412 },
      { onDone() {}, onError() {} }
    )
    const args = lastArgs()
    assert.ok(args.includes('libsvtav1'))
    assert.equal(args[args.indexOf('-hwaccel') + 1], 'nvdec')
    assert.equal(args[args.indexOf('-b:v') + 1], '2950k')
    assert.equal(args[args.indexOf('-g') + 1], '300')
    assert.ok(args.includes('-an'))
    assert.match(args[args.indexOf('-vf') + 1], /^scale=-2:720/)
    assert.equal(args[args.indexOf('-pix_fmt') + 1], 'yuv420p')
    assert.match(args[args.indexOf('-svtav1-params') + 1], /enable-qm=1:qm-min=0/)
  })

  test('une source 10 bits reste en 10 bits', () => {
    new FFmpeg(binStub).compress(
      'id',
      'in.mp4',
      'out.mp4',
      { videoKbps: 2950, audioKbps: 160, scaleHeight: null, fps: 60, durationSec: 30, dixBits: true },
      { onDone() {}, onError() {} }
    )
    const args = lastArgs()
    assert.equal(args[args.indexOf('-pix_fmt') + 1], 'yuv420p10le')
  })

  test('deux moitiés au-delà de 60 s et 16 threads, frontière calée sur une image', () => {
    assert.equal(frontiereCompression(2412.466667, 60, 32), 1206.2333333333333)
    assert.equal(frontiereCompression(59, 60, 32), null)
    assert.equal(frontiereCompression(2412, 60, 12), null)
  })

  test('un masque par CCD sur 32 threads', () => {
    assert.deepEqual(masquesParCcd(32), [String(0xffff), String(0xffff0000)])
    assert.equal(masquesParCcd(12), null)
    assert.equal(masquesParCcd(128), null)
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
