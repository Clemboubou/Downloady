/**
 * TESTS DE BOUT EN BOUT (E2E) — le parcours complet d'un utilisateur réel.
 *
 * On rejoue la séquence exacte de l'application avec son propre code
 * (YtDlp.ts compilé, vrais binaires, vrai réseau) :
 *   coller une URL → analyser → télécharger « Audio seul » → ouvrir le fichier.
 *
 * Le critère de réussite n'est pas « le fichier existe » mais « le fichier est
 * exploitable par l'utilisateur », c'est-à-dire importable dans Audacity/Vegas.
 *
 * Ces tests utilisent le réseau. Ils sont ignorés si les binaires sont absents.
 */
import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, rmSync, mkdirSync, statSync, readdirSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join, extname } from 'node:path'
import {
  build, probe, log, isNleCompatible, binariesInstalled,
  BIN_DIR, FFMPEG, TMP_DIR
} from './helpers.mjs'

const URL_TEST = 'https://www.youtube.com/watch?v=aqz-KE-bpKQ'
const DIR = join(TMP_DIR, 'e2e')
const dispo = binariesInstalled()

let YtDlp, ytdlp

/** Reproduit les dépendances que l'app injecte dans YtDlp (BinaryManager + Settings). */
const binReel = {
  dir: BIN_DIR,
  ffmpegDir: BIN_DIR,
  ffmpegPath: FFMPEG,
  ytdlpPath: join(BIN_DIR, 'yt-dlp.exe'),
  acquireYtdlp: () => () => {}
}
/** Réglages par défaut de l'app : profil « compatible montage », audio en MP3. */
const settingsReels = {
  get: (k) =>
    ({
      youtubeClientFallback: true,
      concurrentFragments: 4,
      mediaProfile: 'compatible',
      audioFormat: 'mp3',
      videoContainer: 'mp4'
    })[k]
}

let formats

before(async () => {
  rmSync(DIR, { recursive: true, force: true })
  mkdirSync(DIR, { recursive: true })
  build('src/main/services/YtDlp.ts', 'YtDlp.real.mjs')
  build('src/shared/formats.ts', 'formats.mjs')
  ;({ YtDlp } = await import('./.build/YtDlp.real.mjs'))
  formats = await import('./.build/formats.mjs')
  ytdlp = new YtDlp(binReel, settingsReels)
  log('e2e.log', '=== Démarrage des tests E2E (réseau réel) ===')
})

after(() => log('e2e.log', `fichiers produits : ${existsSync(DIR) ? readdirSync(DIR).join(', ') : 'aucun'}`))

/** Lance un téléchargement via le code réel de l'app et attend la fin. */
function telecharger(opts, timeoutMs = 240_000) {
  return new Promise((resolve, reject) => {
    let filePath = null
    let dernierPourcent = 0
    const timer = setTimeout(() => reject(new Error('délai dépassé')), timeoutMs)
    ytdlp.start(opts, {
      onProgress: (p) => {
        if (p.totalBytes) dernierPourcent = Math.round((p.downloadedBytes / p.totalBytes) * 100)
      },
      onFilePath: (p) => (filePath = p),
      onDone: () => {
        clearTimeout(timer)
        resolve({ filePath, dernierPourcent })
      },
      onError: (m) => {
        clearTimeout(timer)
        reject(new Error(m))
      }
    })
  })
}

describe('Parcours « Audio seul »', { skip: !dispo && 'binaires non installés', timeout: 300_000 }, () => {
  let resultat

  test('étape 1 — l\'analyse de l\'URL renvoie bien les métadonnées', async () => {
    const info = await ytdlp.analyze(URL_TEST)
    log('e2e.log', `analyse OK : "${info.title}" — ${info.formats.length} formats`)
    assert.ok(info.title.length > 0)
    assert.ok(info.formats.length > 0)
  })

  test('étape 2 — le téléchargement se termine et renvoie un chemin', async () => {
    // Exactement ce que l'app envoie pour « Audio seul », sélecteur lu dans la vraie source.
    resultat = await telecharger({
      url: URL_TEST,
      formatSelector: formats.buildAudioSelector('compatible'),
      outputTemplate: join(DIR, '%(title).100B [%(id)s].%(ext)s'),
      mergeFormat: formats.mergeFormatFor('audio', 'compatible'),
      audioOnly: true
    })
    log('e2e.log', `chemin retourné : ${resultat.filePath}`)
    assert.ok(resultat.filePath, 'aucun chemin final renvoyé par yt-dlp')
    assert.ok(existsSync(resultat.filePath), 'le chemin renvoyé ne pointe sur aucun fichier')
    assert.ok(statSync(resultat.filePath).size > 0, 'fichier vide')
  })

  test('#R5 — l\'extension du fichier correspond à celle annoncée par l\'UI', () => {
    // L'UI dérive son badge de expectedExt() : le test lit la même source.
    const attendue = '.' + formats.expectedExt('audio', 'compatible', 'mp3')
    const reelle = extname(resultat.filePath)
    log('e2e.log', `extension annoncée : ${attendue} — extension réelle : ${reelle}`)
    assert.equal(reelle, attendue, `l'UI annonce ${attendue} mais le fichier est un ${reelle}`)
  })

  test('#R1 — le fichier audio est importable dans Audacity', () => {
    const p = probe(resultat.filePath)
    log('e2e.log', `probe : conteneur=${p.container} audio=${p.audio} vidéo=${p.video}`)
    assert.ok(
      isNleCompatible(p),
      `conteneur ${p.container} / codec ${p.audio} : Audacity ne le décode pas sans FFmpeg externe`
    )
  })

  test('contournement — la conversion MP3 de l\'app rend bien le fichier exploitable', () => {
    const out = join(DIR, 'contournement.mp3')
    execFileSync(FFMPEG, ['-y', '-i', resultat.filePath, '-vn', '-acodec', 'libmp3lame', '-b:a', '192k', out], {
      stdio: 'pipe'
    })
    const p = probe(out)
    log('e2e.log', `après conversion MP3 : conteneur=${p.container} audio=${p.audio}`)
    assert.equal(p.audio, 'mp3')
    assert.ok(isNleCompatible(p))
  })
})

describe('Parcours « Vidéo »', { skip: !dispo && 'binaires non installés', timeout: 420_000 }, () => {
  let resultat

  test('étape 1 — téléchargement en qualité limitée (144p pour aller vite)', async () => {
    resultat = await telecharger({
      url: URL_TEST,
      // Sélecteur produit par l'app, borné en 144p pour un test rapide.
      formatSelector: formats.buildVideoSelector('compatible', 144),
      outputTemplate: join(DIR, 'video_%(id)s.%(ext)s'),
      mergeFormat: formats.mergeFormatFor('video', 'compatible', 'mp4')
    })
    assert.ok(resultat.filePath && existsSync(resultat.filePath))
    log('e2e.log', `vidéo produite : ${resultat.filePath}`)
  })

  test('#R2 — la vidéo produite est importable dans Sony Vegas', () => {
    const p = probe(resultat.filePath)
    log('e2e.log', `probe vidéo : conteneur=${p.container} v=${p.video} a=${p.audio}`)
    assert.ok(
      isNleCompatible(p),
      `le conteneur est bien .mp4 mais contient ${p.video}/${p.audio} : ` +
        'Vegas ne décode nativement ni AV1, ni VP9, ni Opus'
    )
  })

  test('la progression a bien été remontée jusqu\'au bout', () => {
    log('e2e.log', `dernier pourcentage observé : ${resultat.dernierPourcent}%`)
    assert.ok(resultat.dernierPourcent > 0, 'aucune progression remontée')
  })
})

describe('Robustesse des chemins', { skip: !dispo && 'binaires non installés', timeout: 300_000 }, () => {
  test('un titre accentué produit un chemin exploitable (décodage latin1)', async () => {
    // YtDlp.ts:359 décode stdout en latin1 sur Windows. Si yt-dlp émet de l'UTF-8,
    // le chemin remonté serait mojibaké et le fichier introuvable.
    const r = await telecharger({
      url: URL_TEST,
      formatSelector: 'worstaudio/worst',
      outputTemplate: join(DIR, 'accents_éàü_%(id)s.%(ext)s'),
      mergeFormat: undefined
    })
    log('e2e.log', `chemin accentué renvoyé : ${r.filePath}`)
    assert.ok(r.filePath, 'aucun chemin renvoyé')
    assert.ok(
      existsSync(r.filePath),
      `le chemin renvoyé par l'app ne correspond à aucun fichier réel — décodage cassé`
    )
  })
})
