/**
 * Faux module `child_process`, injecté par esbuild (--alias) dans le code testé.
 *
 * POURQUOI : pour un test *unitaire*, on veut vérifier les ARGUMENTS que le code
 * construit, sans lancer le moindre binaire. On remplace donc spawn/execFile par
 * des espions qui enregistrent leurs appels puis simulent une sortie.
 *
 * L'état vit sur `globalThis` : esbuild INLINE ce module dans chaque bundle qu'il
 * produit, si bien que chaque service testé en aurait sinon sa propre copie
 * isolée — le test ne verrait jamais les appels enregistrés.
 */
import { EventEmitter } from 'node:events'

const etat = (globalThis.__fakeCP ??= {
  calls: [],
  stdoutReply: '{}',
  spawnScript: { lines: [], exitCode: 0 },
  execErrors: []
})

/** Historique de tous les appels : { fn, cmd, args, opts }. */
export const calls = etat.calls

export function resetCalls() {
  etat.calls.length = 0
  etat.stdoutReply = '{}'
  etat.spawnScript = { lines: [], exitCode: 0 }
  etat.execErrors = []
}

/** Fait échouer les prochains appels à execFile, avec ces textes sur stderr. */
export function setExecErrors(stderrs) {
  etat.execErrors = [...stderrs]
}

/** Réponse JSON que le faux execFile renverra (pour analyze()). */
export function setStdoutReply(s) {
  etat.stdoutReply = s
}

/** Lignes que le faux spawn émettra sur stdout, puis code de sortie. */
export function setSpawnScript(lines, exitCode = 0) {
  etat.spawnScript = { lines, exitCode }
}

class FakeChild extends EventEmitter {
  constructor() {
    super()
    this.stdout = new EventEmitter()
    this.stderr = new EventEmitter()
    this.killed = false
  }
  kill() {
    this.killed = true
  }
}

export function spawn(cmd, args, opts) {
  etat.calls.push({ fn: 'spawn', cmd, args, opts })
  const child = new FakeChild()
  // Émission asynchrone : le code appelant doit avoir le temps de brancher ses listeners.
  setImmediate(() => {
    for (const line of etat.spawnScript.lines) child.stdout.emit('data', Buffer.from(line + '\n'))
    child.emit('close', etat.spawnScript.exitCode, null)
  })
  return child
}

export function execFile(cmd, args, opts, cb) {
  etat.calls.push({ fn: 'execFile', cmd, args, opts })
  const done = typeof opts === 'function' ? opts : cb
  setImmediate(() => done(null, etat.stdoutReply, ''))
  return new FakeChild()
}

// promisify(execFile) lit ce symbole pour renvoyer { stdout, stderr } au lieu d'un seul argument.
execFile[Symbol.for('nodejs.util.promisify.custom')] = (cmd, args, opts) => {
  etat.calls.push({ fn: 'execFile', cmd, args, opts })
  const stderr = etat.execErrors.shift()
  if (stderr !== undefined) return Promise.reject(Object.assign(new Error('échec'), { stderr, code: 1 }))
  return Promise.resolve({ stdout: etat.stdoutReply, stderr: '' })
}

/** Présent pour la compilation de MediaEditor ; aucun test ne le déclenche. */
export function execFileSync(cmd, args) {
  etat.calls.push({ cmd, args })
  return ''
}

export default { spawn, execFile, execFileSync }
