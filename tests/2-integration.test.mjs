/**
 * TESTS D'INTÉGRATION — plusieurs modules réels fonctionnent-ils ensemble ?
 *
 * Ici on utilise les VRAIS binaires (yt-dlp, ffmpeg) installés par l'app, mais
 * sans rien télécharger : yt-dlp est interrogé en mode simulation (`--simulate`)
 * pour révéler quel format il CHOISIRAIT avec les sélecteurs de l'application.
 *
 * C'est le test qui relie « ce que l'UI demande » à « ce que le moteur produit ».
 */
import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { writeFileSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { YTDLP, FFMPEG, FFPROBE, BIN_DIR, TMP_DIR, build, probe, log, binariesInstalled } from './helpers.mjs'

/** Vidéo de test courte, libre de droits (Blender Foundation), stable depuis 2008. */
const URL_TEST = 'https://www.youtube.com/watch?v=aqz-KE-bpKQ'

/**
 * Les sélecteurs viennent de la VRAIE source (src/shared/formats.ts), jamais
 * d'une copie : un test qui duplique le code testé ne détecte plus rien le jour
 * où le code change.
 */
build('src/shared/formats.ts', 'formats.mjs')
const { buildVideoSelector, buildAudioSelector } = await import('./.build/formats.mjs')

const SELECTEURS = {
  'Meilleure qualité': buildVideoSelector('compatible'),
  '1080p': buildVideoSelector('compatible', 1080),
  'Audio seul': buildAudioSelector('compatible')
}

const dispo = binariesInstalled()

/** Appelle le vrai yt-dlp avec le PATH enrichi, comme le fait YtDlp.env(). */
function ytdlp(args, timeout = 120_000) {
  const path = `${BIN_DIR};${process.env.PATH ?? ''}`
  return execFileSync(YTDLP, args, {
    encoding: 'utf8',
    timeout,
    env: { ...process.env, PATH: path, Path: path }
  })
}

before(() => log('integration.log', '=== Démarrage des tests d\'intégration ==='))
after(() => rmSync(join(TMP_DIR, 'integration'), { recursive: true, force: true }))

describe('Détection des binaires par yt-dlp', { skip: !dispo && 'binaires non installés' }, () => {
  test('#R3 — ffprobe est présent à côté de ffmpeg', () => {
    assert.ok(
      existsSync(FFPROBE),
      `ffprobe.exe absent de ${BIN_DIR} : --ffmpeg-location pointe ce dossier, ` +
        'yt-dlp y épingle ffmpeg ET ffprobe et ne cherche plus dans le PATH'
    )
  })

  test('yt-dlp trouve bien ffmpeg via --ffmpeg-location', () => {
    const out = ytdlp(['--ffmpeg-location', BIN_DIR, '--verbose', '--version'], 30_000)
    log('integration.log', `yt-dlp version : ${out.trim().split('\n').at(-1)}`)
    assert.ok(out.length > 0)
  })
})

describe('Format réellement choisi par yt-dlp', { skip: !dispo && 'binaires non installés' }, () => {
  /** Demande à yt-dlp ce qu'il sélectionnerait, sans télécharger. */
  const simuler = (selector) => {
    const out = ytdlp([
      '--simulate',
      '--no-playlist',
      '--ffmpeg-location', BIN_DIR,
      '-f', selector,
      '--print', '%(format_id)s|%(ext)s|%(vcodec)s|%(acodec)s',
      '--', URL_TEST
    ])
    const [formatId, ext, vcodec, acodec] = out.trim().split('\n').at(-1).split('|')
    log('integration.log', `sélecteur "${selector}" -> ${formatId} ext=${ext} v=${vcodec} a=${acodec}`)
    return { formatId, ext, vcodec, acodec }
  }

  test('#R1 — « Audio seul » doit produire un conteneur lisible par Audacity', () => {
    const r = simuler(SELECTEURS['Audio seul'])
    assert.notEqual(
      r.ext,
      'webm',
      `yt-dlp choisit ${r.formatId} (${r.acodec}/${r.ext}) : Audacity ne lit ni WebM ni Opus`
    )
  })

  test('#R1 — « Audio seul » ne doit pas sortir en Opus', () => {
    const r = simuler(SELECTEURS['Audio seul'])
    assert.ok(!/opus/i.test(r.acodec), `codec audio sélectionné : ${r.acodec}`)
  })

  test('#R2 — « Meilleure qualité » doit sortir en H.264', () => {
    const r = simuler(SELECTEURS['Meilleure qualité'])
    assert.match(
      r.vcodec,
      /avc1|h264/i,
      `codec vidéo ${r.vcodec} : Sony Vegas ne décode ni AV1 ni VP9 nativement`
    )
  })

  test('#R2 — « 1080p » doit sortir en H.264 + AAC', () => {
    const r = simuler(SELECTEURS['1080p'])
    assert.match(r.vcodec, /avc1|h264/i, `vidéo : ${r.vcodec}`)
    assert.match(r.acodec, /mp4a|aac/i, `audio : ${r.acodec}`)
  })

  test('#R1 — le sélecteur audio donne le même conteneur quelle que soit la vidéo', () => {
    // Point central : le résultat de `bestaudio/best` dépend des pistes offertes par
    // la vidéo. Certaines proposent un AAC de fort débit (qui gagne), la plupart non
    // (Opus l'emporte). Le format de sortie n'est donc pas déterministe.
    const echantillon = {
      'Big Buck Bunny (piste AAC 5.1 384 kb/s)': URL_TEST,
      'Aznavour — Hier Encore': 'https://www.youtube.com/watch?v=e_ltsv-GHbI'
    }
    const obtenus = {}
    for (const [nom, url] of Object.entries(echantillon)) {
      const out = ytdlp([
        '--simulate', '--no-playlist', '--ffmpeg-location', BIN_DIR,
        '-f', SELECTEURS['Audio seul'],
        '--print', '%(format_id)s|%(ext)s|%(acodec)s',
        '--', url
      ])
      obtenus[nom] = out.trim().split('\n').at(-1)
      log('integration.log', `  ${nom} -> ${obtenus[nom]}`)
    }
    const conteneurs = new Set(Object.values(obtenus).map((v) => v.split('|')[1]))
    assert.equal(
      conteneurs.size,
      1,
      `le même réglage « Audio seul » produit ${[...conteneurs].join(' ou ')} selon la vidéo :\n  ` +
        Object.entries(obtenus).map(([k, v]) => `${k} -> ${v}`).join('\n  ')
    )
  })

  test('un sélecteur corrigé produirait bien du H.264 + AAC (validation du correctif)', () => {
    const corrige =
      "bestvideo[vcodec~='^(avc|h264)']+bestaudio[ext=m4a]/best[vcodec~='^(avc|h264)']/bestvideo+bestaudio/best"
    const r = simuler(corrige)
    assert.match(r.vcodec, /avc1|h264/i)
    assert.match(r.acodec, /mp4a|aac/i)
  })
})

describe('Chaîne de conversion ffmpeg', { skip: !dispo && 'binaires non installés' }, () => {
  const dir = join(TMP_DIR, 'integration')
  let sourceOpus

  before(() => {
    rmSync(dir, { recursive: true, force: true })
    execFileSync('cmd', ['/c', 'mkdir', dir.replace(/\//g, '\\')], { stdio: 'ignore' })
    // Fabrique un WebM/Opus audio-seul : réplique exacte de ce que l'app livre.
    sourceOpus = join(dir, 'source [ab-12].webm')
    execFileSync(FFMPEG, [
      '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3',
      '-c:a', 'libopus', '-b:a', '128k', sourceOpus
    ], { stdio: 'pipe' })
  })

  test('le fichier de départ reproduit bien le symptôme (WebM/Opus)', () => {
    const p = probe(sourceOpus)
    log('integration.log', `source fabriquée : ${p.container} / audio=${p.audio}`)
    assert.equal(p.audio, 'opus')
    assert.ok(p.container.includes('webm'))
  })

  test('convertToMp3 (FFmpeg.ts:47) produit un vrai MP3 lisible', () => {
    const out = join(dir, 'sortie.mp3')
    execFileSync(FFMPEG, ['-y', '-i', sourceOpus, '-vn', '-acodec', 'libmp3lame', '-b:a', '192k', out], {
      stdio: 'pipe'
    })
    const p = probe(out)
    log('integration.log', `après convertToMp3 : ${p.container} / audio=${p.audio}`)
    assert.equal(p.audio, 'mp3')
  })

  test('#R7 — la découpe rend le fichier exploitable au lieu de recopier l\'Opus', async () => {
    // On passe par la vraie classe FFmpeg de l'app, pas par une commande écrite ici :
    // c'est son choix de conteneur cible qui est en cause, pas ffmpeg.
    build('src/main/services/FFmpeg.ts', 'FFmpeg.real.mjs')
    const { FFmpeg } = await import('./.build/FFmpeg.real.mjs')
    const ff = new FFmpeg({ ffmpegPath: FFMPEG, ffprobePath: FFPROBE })

    const out = join(dir, 'decoupe.mp3')
    await new Promise((resolve, reject) => {
      ff.trim(
        'test-trim', sourceOpus, out,
        { start: 0, end: 1, fadeIn: 0, fadeOut: 0, target: 'mp3', hasVideo: false },
        { onDone: resolve, onError: (m) => reject(new Error(m)) }
      )
    })
    const p = probe(out)
    log('integration.log', `après découpe : ${p.container} / audio=${p.audio}`)
    assert.notEqual(p.audio, 'opus', 'la découpe produit encore de l\'Opus')
    assert.equal(p.audio, 'mp3')
  })

  test('#J5 — le fondu sans -b:a dégrade le débit à 64 kb/s', () => {
    const out = join(dir, 'fondu.webm')
    let stderr = ''
    try {
      execFileSync(FFMPEG, [
        '-y', '-ss', '0', '-i', sourceOpus, '-t', '2',
        '-af', 'afade=t=in:st=0:d=1', '-vf', 'fade=t=in:st=0:d=1',
        '-avoid_negative_ts', 'make_zero', out
      ], { stdio: 'pipe' })
    } catch (e) {
      stderr = String(e.stderr ?? '')
    }
    const combine = stderr + (existsSync(out) ? '' : ' (aucune sortie)')
    log('integration.log', `fondu : ${combine.slice(0, 300)}`)
    assert.ok(
      !/No bit rate set|Defaulting to 64000/.test(combine),
      'libopus retombe à 64 kb/s faute de -b:a : perte de qualité silencieuse'
    )
  })
})
