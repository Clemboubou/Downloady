/**
 * TESTS SYSTÈME — l'application entière dans son environnement réel.
 *
 * On ne simule rien : on inspecte l'installation effective sur cette machine,
 * la base de données de l'app, et les fichiers qu'elle a réellement livrés à
 * l'utilisateur dans son dossier de téléchargement.
 */
import { test, describe, before } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, statSync, readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join, extname, basename } from 'node:path'
import { homedir } from 'node:os'
import {
  probe, log, isNleCompatible, binariesInstalled,
  BIN_DIR, YTDLP, FFMPEG, FFPROBE, DOWNLOADS_DIR, PROJECT_DIR
} from './helpers.mjs'

const USER_DATA = join(homedir(), 'AppData', 'Roaming', 'downloady')
const DB_PATH = join(USER_DATA, 'downloads.db')

before(() => log('systeme.log', '=== Démarrage des tests système ==='))

describe('Installation des binaires', () => {
  test('yt-dlp est installé', () => assert.ok(existsSync(YTDLP), `absent : ${YTDLP}`))
  test('ffmpeg est installé', () => assert.ok(existsSync(FFMPEG), `absent : ${FFMPEG}`))

  test('#R3 — ffprobe est installé à côté de ffmpeg', () => {
    const presents = existsSync(BIN_DIR) ? readdirSync(BIN_DIR) : []
    log('systeme.log', `contenu de ${BIN_DIR} : ${presents.join(', ') || '(vide)'}`)
    assert.ok(
      existsSync(FFPROBE),
      'ffprobe.exe est pourtant livré dans l\'archive ffmpeg (BtbN) : il est extrait ' +
        'puis effacé avec le dossier temporaire (BinaryManager.ts:214-220)'
    )
  })

  test('les binaires installés sont réellement exécutables', { skip: !binariesInstalled() }, () => {
    const v = execFileSync(YTDLP, ['--version'], { encoding: 'utf8', timeout: 30_000 }).trim()
    log('systeme.log', `yt-dlp --version : ${v}`)
    assert.match(v, /\d{4}\.\d{2}\.\d{2}/)
  })
})

describe('Cohérence de la base de données', () => {
  let lignes = []

  before(async () => {
    if (!existsSync(DB_PATH)) return
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(DB_PATH, { readOnly: true })
    lignes = db.prepare('SELECT id, title, ext, status, filePath FROM downloads').all()
    db.close()
    log('systeme.log', `base : ${lignes.length} lignes`)
  })

  test('la base de l\'application existe', () => {
    assert.ok(existsSync(DB_PATH), `base introuvable : ${DB_PATH}`)
  })

  test('#R5 — la colonne « ext » correspond à l\'extension réelle du fichier', () => {
    const menteuses = lignes
      .filter((r) => r.status === 'completed' && r.filePath)
      .filter((r) => extname(r.filePath).slice(1).toLowerCase() !== String(r.ext).toLowerCase())
    for (const r of menteuses) {
      log('systeme.log', `  base dit "${r.ext}" — fichier réel "${extname(r.filePath)}" (${r.title})`)
    }
    assert.equal(
      menteuses.length,
      0,
      `${menteuses.length} ligne(s) sur ${lignes.length} annoncent un format différent du fichier livré`
    )
  })

  test('aucune ligne « terminée » ne pointe sur un fichier absent', () => {
    const fantomes = lignes.filter((r) => r.status === 'completed' && (!r.filePath || !existsSync(r.filePath)))
    for (const r of fantomes) log('systeme.log', `  fantôme : "${r.title}" -> "${r.filePath}"`)
    assert.equal(fantomes.length, 0, `${fantomes.length} ligne(s) terminée(s) sans fichier sur disque`)
  })
})

describe('Fichiers réellement livrés à l\'utilisateur', () => {
  const fichiers = existsSync(DOWNLOADS_DIR)
    ? readdirSync(DOWNLOADS_DIR)
        .map((f) => join(DOWNLOADS_DIR, f))
        .filter((f) => statSync(f).isFile())
    : []

  test('le dossier de téléchargement de l\'app existe', () => {
    assert.ok(existsSync(DOWNLOADS_DIR), `introuvable : ${DOWNLOADS_DIR}`)
  })

  test('#R1/#R2 — tous les fichiers produits sont importables dans un logiciel de montage', () => {
    const rejetes = []
    for (const f of fichiers) {
      const p = probe(f)
      const ok = isNleCompatible(p)
      log('systeme.log', `  ${ok ? 'OK ' : 'KO '} ${basename(f)} — ${p.container} | v=${p.video} | a=${p.audio}`)
      if (!ok) rejetes.push(`${basename(f)} (${p.video ?? '-'}/${p.audio ?? '-'})`)
    }
    assert.equal(
      rejetes.length,
      0,
      `${rejetes.length}/${fichiers.length} fichiers refusés par Vegas/Audacity :\n  - ` + rejetes.join('\n  - ')
    )
  })

  test('aucun résidu de téléchargement (.part, .ytdl, fragments)', () => {
    const residus = fichiers.filter((f) => /\.(part|ytdl)$|\.f\d+\./.test(f))
    assert.equal(residus.length, 0, `résidus : ${residus.map(basename).join(', ')}`)
  })
})

describe('Santé du projet', () => {
  test('le code compile sans erreur de types', () => {
    try {
      execFileSync('npm', ['run', 'typecheck'], {
        cwd: PROJECT_DIR, encoding: 'utf8', timeout: 300_000, shell: true, stdio: 'pipe'
      })
    } catch (e) {
      const sortie = `${e.stdout ?? ''}${e.stderr ?? ''}`
      log('systeme.log', `typecheck KO :\n${sortie.slice(0, 2000)}`)
      assert.fail(`typecheck en échec :\n${sortie.slice(0, 1500)}`)
    }
  })

  test('le projet possède une suite de tests déclarée dans package.json', () => {
    const pkg = JSON.parse(readFileSync(join(PROJECT_DIR, 'package.json'), 'utf8'))
    assert.ok(pkg.scripts?.test, 'aucun script "test" : les tests ne seront jamais lancés en CI')
  })
})
