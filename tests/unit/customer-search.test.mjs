// Unit test for the customer and batch search terms. Run with: npm run test:unit
//
// The patterns are run against a real SQLite LIKE (node:sqlite), because the
// thing under test is how SQLite reads them.

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'pharmapos-search-terms-'))

// bin/esbuild is a JS shim on Windows but the native binary on macOS/Linux.
const ESBUILD = path.join(ROOT, 'node_modules/esbuild/bin/esbuild')
const esbuildIsJs = fs.readFileSync(ESBUILD).subarray(0, 2).toString() === '#!'
const bundle = async (source) => {
  const out = path.join(work, path.basename(source, '.ts') + '.mjs')
  execFileSync(
    esbuildIsJs ? process.execPath : ESBUILD,
    [
      ...(esbuildIsJs ? [ESBUILD] : []),
      path.join(ROOT, source),
      '--bundle',
      '--format=esm',
      `--outfile=${out}`
    ],
    { stdio: ['ignore', 'ignore', 'inherit'] }
  )
  return import(pathToFileURL(out).href)
}

const { customerSearchPatterns } = await bundle('src/shared/customers.ts')
const { containsPattern } = await bundle('src/shared/like.ts')

const db = new DatabaseSync(':memory:')
db.exec('CREATE TABLE c (name TEXT, phone TEXT)')
for (const [name, phone] of [
  ['Nimal Perera', '0771234567'],
  ['Kamala Silva', '0712223333'],
  ['A_B Traders', null],
  ['50% Club', null],
  ['Back\\slash', null]
]) {
  db.prepare('INSERT INTO c VALUES (?, ?)').run(name, phone)
}

const search = (query) => {
  const { text, phone } = customerSearchPatterns(query)
  return db
    .prepare(
      `SELECT name FROM c WHERE name LIKE ? ESCAPE '\\' OR phone LIKE ? ESCAPE '\\'
       OR phone LIKE ? ESCAPE '\\' ORDER BY name`
    )
    .all(text, text, phone)
    .map((r) => r.name)
}

let pass = 0
const failures = []
const check = (query, expected) => {
  const got = search(query)
  if (JSON.stringify(got) === JSON.stringify(expected)) {
    pass++
    console.log(`  ok   ${JSON.stringify(query)}`)
  } else {
    failures.push(query)
    console.log(`  FAIL ${JSON.stringify(query)} — ${JSON.stringify(got)}`)
  }
}

for (const spelling of [
  '0771234567',
  '077 123 4567',
  '077-123-4567',
  '+94771234567',
  '+94 77 123 4567',
  '0094771234567',
  '94771234567',
  '077 123',
  '+9477123'
]) {
  check(spelling, ['Nimal Perera'])
}
check('nimal', ['Nimal Perera'])
check('_', ['A_B Traders'])
check('%', ['50% Club'])
check('A_B', ['A_B Traders'])
check('Nim%ra', [])
check('\\', ['Back\\slash'])

// The batch search uses the same escaping.
const batch = db.prepare("SELECT ? LIKE ? ESCAPE '\\' AS hit")
for (const [value, term, hit] of [
  ['LOT_7', '_7', 1],
  ['LOT-7', '_7', 0],
  ['10% w/v', '10%', 1],
  ['100 ml', '10%', 0]
]) {
  if (batch.get(value, containsPattern(term)).hit === hit) pass++
  else failures.push(`${value} / ${term}`)
}

fs.rmSync(work, { recursive: true, force: true })
console.log(`\n${pass}/${pass + failures.length} passed`)
if (failures.length) process.exit(1)
