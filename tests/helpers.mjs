/**
 * Outils communs aux 4 niveaux de tests.
 *
 * POURQUOI un build maison : le code source est en TypeScript et vit dans une app
 * Electron. Pour le tester avec le runner natif de Node (`node --test`), on le
 * transpile à la volée avec esbuild — déjà présent dans node_modules via Vite,
 * donc aucune dépendance supplémentaire à installer.
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, appendFileSync, existsSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'

export const TESTS_DIR = dirname(fileURLToPath(import.meta.url))
export const PROJECT_DIR = dirname(TESTS_DIR)
export const BUILD_DIR = join(TESTS_DIR, '.build')
export const LOGS_DIR = join(TESTS_DIR, 'logs')
export const TMP_DIR = join(TESTS_DIR, '.tmp')

/** Dossier où l'app installe ses binaires au runtime (userData d'Electron). */
export const BIN_DIR = join(homedir(), 'AppData', 'Roaming', 'downloady', 'bin')
export const YTDLP = join(BIN_DIR, 'yt-dlp.exe')
export const FFMPEG = join(BIN_DIR, 'ffmpeg.exe')
export const FFPROBE = join(BIN_DIR, 'ffprobe.exe')

/**
 * Dossier de sortie réel de l'app (là où atterrissent les fichiers de l'utilisateur) :
 * celui choisi dans les réglages, sinon le dossier par défaut.
 */
export const DOWNLOADS_DIR = (() => {
  try {
    const reglages = JSON.parse(
      readFileSync(join(homedir(), 'AppData', 'Roaming', 'downloady', 'settings.json'), 'utf8')
    )
    if (typeof reglages.downloadDir === 'string' && reglages.downloadDir) return reglages.downloadDir
  } catch {
    // Pas de réglages lisibles : dossier par défaut.
  }
  return join(homedir(), 'Downloads', 'Downloady')
})()

// On vise l'exécutable natif et non le shim .cmd : depuis Node 20, spawn refuse
// les .cmd/.bat sans `shell: true` (correctif CVE-2024-27980).
const ESBUILD = join(PROJECT_DIR, 'node_modules', '@esbuild', 'win32-x64', 'esbuild.exe')

for (const d of [BUILD_DIR, LOGS_DIR, TMP_DIR]) mkdirSync(d, { recursive: true })

/**
 * Transpile un service TypeScript en module ESM importable.
 * @param {string} relSrc  chemin relatif depuis la racine du projet
 * @param {string} outName nom du fichier produit dans .build/
 * @param {boolean} fakeChildProcess remplace `child_process` par nos espions (tests unitaires)
 * @param {boolean} fakeElectron remplace `electron` par un double (services qui lisent `app`)
 */
export function build(relSrc, outName, fakeChildProcess = false, fakeElectron = false) {
  const out = join(BUILD_DIR, outName)
  const args = [
    join(PROJECT_DIR, relSrc),
    '--bundle',
    '--platform=node',
    '--format=esm',
    '--packages=external',
    `--outfile=${out}`,
    '--log-level=error'
  ]
  if (fakeChildProcess) {
    args.push(`--alias:child_process=${join(TESTS_DIR, 'fake-child-process.mjs')}`)
    // L'alias ne doit pas être traité comme un paquet externe, sinon esbuild ne l'inline pas.
    args.push('--external:node:*')
  }
  if (fakeElectron) args.push(`--alias:electron=${join(TESTS_DIR, 'fake-electron.mjs')}`)
  execFileSync(ESBUILD, args, { stdio: 'pipe' })
  return out
}

/**
 * Lit le conteneur et les codecs réels d'un fichier média via ffmpeg.
 * On utilise `ffmpeg -i` et non ffprobe : ffprobe est justement absent de
 * l'installation (c'est l'un des bugs audités).
 * @returns {{container: string|null, video: string|null, audio: string|null, duration: string|null, raw: string}}
 */
export function probe(file) {
  let raw = ''
  try {
    execFileSync(FFMPEG, ['-hide_banner', '-i', file], { stdio: 'pipe' })
  } catch (e) {
    // ffmpeg sort en code 1 quand aucune sortie n'est demandée : c'est le cas nominal ici.
    raw = String(e.stderr ?? '')
  }
  // Attention : un nom de format ffmpeg contient des virgules ("matroska,webm"),
  // il faut donc s'arrêter sur le ", from" et non sur la première virgule.
  const container = raw.match(/^Input #0, (.+?), from /m)?.[1] ?? null
  const video = raw.match(/Stream #\d+:\d+.*: Video: (\w+)/)?.[1] ?? null
  const audio = raw.match(/Stream #\d+:\d+.*: Audio: (\w+)/)?.[1] ?? null
  const duration = raw.match(/Duration: ([\d:.]+)/)?.[1] ?? null
  return { container, video, audio, duration, raw }
}

/** Codecs et conteneurs réellement importables dans Sony Vegas / Audacity (sans plugin). */
export const NLE_SAFE = {
  containers: ['mov,mp4,m4a,3gp,3g2,mj2', 'mp3', 'wav', 'avi', 'matroska,webm'],
  video: ['h264', 'mpeg4', 'prores', 'dnxhd', 'mjpeg'],
  audio: ['aac', 'mp3', 'pcm_s16le', 'pcm_s24le', 'ac3']
}

/**
 * Un fichier est-il exploitable dans un logiciel de montage grand public ?
 * Vegas et Audacity ne décodent nativement ni VP9, ni AV1, ni Opus, ni Vorbis.
 */
export function isNleCompatible(p) {
  const videoOk = p.video === null || NLE_SAFE.video.includes(p.video)
  const audioOk = p.audio === null || NLE_SAFE.audio.includes(p.audio)
  const containerOk = p.container === null || !p.container.includes('webm') || videoOk
  return videoOk && audioOk && containerOk
}

/** Journalise une ligne dans tests/logs/<nom>.log ET sur la sortie standard. */
export function log(file, line) {
  const stamp = new Date().toISOString()
  appendFileSync(join(LOGS_DIR, file), `[${stamp}] ${line}\n`, 'utf8')
  console.log(line)
}

export function binariesInstalled() {
  return existsSync(YTDLP) && existsSync(FFMPEG)
}
