/**
 * Lance les 4 niveaux de tests, journalise tout dans tests/logs/ et affiche un résumé.
 *
 *   node tests/run-all.mjs            → tout
 *   node tests/run-all.mjs 1 2 4      → seulement les niveaux choisis (saute le réseau)
 */
import { spawnSync } from 'node:child_process'
import { writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { TESTS_DIR, LOGS_DIR } from './helpers.mjs'

const NIVEAUX = [
  { n: '1', fichier: '1-unitaires.test.mjs', titre: 'Tests unitaires', reseau: false },
  { n: '2', fichier: '2-integration.test.mjs', titre: 'Tests d\'intégration', reseau: true },
  { n: '3', fichier: '3-e2e.test.mjs', titre: 'Tests de bout en bout (E2E)', reseau: true },
  { n: '4', fichier: '4-systeme.test.mjs', titre: 'Tests système', reseau: false }
]

mkdirSync(LOGS_DIR, { recursive: true })

const choisis = process.argv.slice(2)
const aLancer = choisis.length ? NIVEAUX.filter((l) => choisis.includes(l.n)) : NIVEAUX

const resume = []
let sortieGlobale = ''

for (const niveau of aLancer) {
  console.log(`\n${'='.repeat(70)}\n${niveau.titre}${niveau.reseau ? '  (réseau requis)' : ''}\n${'='.repeat(70)}`)

  const r = spawnSync(process.execPath, ['--test', '--test-reporter=spec', join(TESTS_DIR, niveau.fichier)], {
    encoding: 'utf8',
    timeout: 900_000
  })
  const sortie = `${r.stdout ?? ''}${r.stderr ?? ''}`
  console.log(sortie)
  sortieGlobale += `\n\n${'='.repeat(70)}\n${niveau.titre}\n${'='.repeat(70)}\n${sortie}`

  // Le rapporteur "spec" préfixe ses totaux (« ℹ pass 12 ») : on ne peut pas ancrer en début de ligne.
  const lire = (cle) => Number(sortie.match(new RegExp(`${cle} (\\d+)`))?.[1] ?? 0)
  resume.push({
    titre: niveau.titre,
    reussis: lire('pass'),
    echoues: lire('fail'),
    ignores: lire('skipped')
  })
}

writeFileSync(join(LOGS_DIR, 'resultats.log'), sortieGlobale, 'utf8')

console.log(`\n${'='.repeat(70)}\nRÉSUMÉ\n${'='.repeat(70)}`)
let totalEchecs = 0
for (const l of resume) {
  totalEchecs += l.echoues
  const etat = l.echoues === 0 ? 'OK ' : 'KO '
  console.log(
    `${etat} ${l.titre.padEnd(32)} ${String(l.reussis).padStart(3)} réussis  ` +
      `${String(l.echoues).padStart(3)} échoués  ${String(l.ignores).padStart(3)} ignorés`
  )
}
console.log(`\nJournal complet : ${join(LOGS_DIR, 'resultats.log')}`)
console.log(
  totalEchecs === 0
    ? '\nAucun échec.'
    : `\n${totalEchecs} test(s) en échec — chacun correspond à un finding du rapport d'audit.`
)
process.exit(0) // le rapport porte le verdict ; on ne veut pas casser un pipeline ici
