/* eslint-disable @typescript-eslint/explicit-function-return-type -- plain .mjs, no annotations */
// Unit test for the audit log's search and its CSV export.
//
// The export stopped at 10,000 entries without saying so, printed UTC times and
// took the UTC date for its file name. The search box only looked at the 50
// entries already on the screen.
//
// Like the ledger test, this re-runs itself under Asia/Colombo where TZ can be
// set that way, so the UTC/local split is really exercised.

import { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { mock } from 'node:test'
import { fileURLToPath } from 'node:url'

const COLOMBO = process.env.TZ === 'Asia/Colombo'
if (process.platform !== 'win32' && !COLOMBO) {
  const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], {
    stdio: 'inherit',
    env: { ...process.env, TZ: 'Asia/Colombo' }
  })
  process.exit(r.status ?? 1)
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'pharmapos-audit-test-'))

const db = new DatabaseSync(':memory:')
globalThis.__db = db
// The table and the index the app has (0000_chilly_alice.sql, migration 2).
db.exec(`
  CREATE TABLE audit_log (
    id TEXT PRIMARY KEY NOT NULL, timestamp TEXT NOT NULL, user_id TEXT, user_name TEXT,
    action TEXT NOT NULL, entity_type TEXT NOT NULL, entity_id TEXT, details TEXT
  );
  CREATE INDEX idx_audit_timestamp ON audit_log(timestamp, id);
`)

await createRequire(path.join(ROOT, 'package.json'))('esbuild').build({
  entryPoints: { audit: path.join(ROOT, 'src/main/services/audit.ts') },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outdir: work,
  logLevel: 'error',
  plugins: [
    {
      name: 'stubs',
      setup(b) {
        const stubs = {
          database: `exports.getDatabase = () => globalThis.__db
            exports.generateId = () => crypto.randomUUID()`,
          logger: 'exports.logError = console.error'
        }
        b.onResolve({ filter: /\/(database|logger)$/ }, (a) => ({
          path: path.basename(a.path),
          namespace: 'stub'
        }))
        b.onLoad({ filter: /.*/, namespace: 'stub' }, (a) => ({ contents: stubs[a.path] }))
      }
    }
  ]
})
const { queryAuditLog, exportAuditLogCsv, auditCsvFileName } = createRequire(
  path.join(work, 'x.js')
)('./audit.js')

let pass = 0
const failures = []
const check = (name, actual, expected) => {
  if (JSON.stringify(actual) === JSON.stringify(expected)) {
    pass++
    console.log(`  ok   ${name}`)
  } else {
    failures.push(name)
    console.log(`  FAIL ${name} → got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`)
  }
}

const insert = db.prepare('INSERT INTO audit_log VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
const add = (id, timestamp, { user = 'Kamal', action, entity = 'user', entityId, details } = {}) =>
  insert.run(
    id,
    timestamp,
    null,
    user,
    action ?? 'USER_LOGIN',
    entity,
    entityId ?? null,
    details ? JSON.stringify(details) : null
  )

// ── Search ────────────────────────────────────────────────────────────────────

add('a1', '2026-12-01T04:00:00.000Z', {
  action: 'STOCK_ADJUSTED',
  entity: 'stock_batch',
  entityId: 'batch-7',
  details: { from: 100, to: 60, reason: 'Broken 50% blister' }
})
add('a2', '2026-12-02T04:00:00.000Z', { user: null, action: 'BACKUP_CREATED', entity: 'backup' })
add('a3', '2026-12-03T04:00:00.000Z', { user: 'Nimal', details: { opening_cash: 5000 } })
add('a4', '2026-12-04T04:00:00.000Z', { user: 'නිමල්', action: 'SHIFT_ENDED', entity: 'shift' })

const found = (search, more = {}) => queryAuditLog({ search, ...more }).entries.map((e) => e.id)

console.log('\nSearch looks at the whole entry')
check('user', found('nimal'), ['a3'])
check('user, in Sinhala', found('නිමල්'), ['a4'])
check('a missing user reads "system"', found('system'), ['a2'])
check('action, as two words', found('shift ended'), ['a4'])
check('entity id', found('BATCH-7'), ['a1'])
check('details', found('blister'), ['a1'])
check('details typed the way the screen shows them', found('opening_cash: 5000'), ['a3'])
check('every word has to match', found('blister nimal'), [])
check('spaces only is no search', found('   ').length, 4)
check(
  '% and _ are ordinary characters',
  [found('50%'), found('0%0'), found('a_j')],
  [['a1'], [], []]
)
check('a stray quote or backslash is harmless', [found('"blister"'), found('\\')], [['a1'], []])
check('the total counts the matches', queryAuditLog({ search: 'blister', limit: 50 }).total, 1)
check('it narrows the other filters', found('a', { action: 'USER_LOGIN' }), ['a3'])

console.log('\nEntries of the same millisecond keep one order across pages')
db.exec('DELETE FROM audit_log')
for (let i = 0; i < 9; i++) add(`t${(i * 7) % 9}`, '2026-12-01T00:00:00.000Z')
const paged = [0, 3, 6].flatMap((offset) => queryAuditLog({ limit: 3, offset }).entries)
check('each on exactly one page', new Set(paged.map((e) => e.id)).size, 9)

// ── Export ────────────────────────────────────────────────────────────────────

const file = path.join(work, 'out.csv')
const lines = () => fs.readFileSync(file, 'utf8').trimEnd().split('\n')

console.log('\nThe export holds everything')
db.exec('DELETE FROM audit_log; BEGIN')
const start = Date.parse('2026-01-01T00:00:00.000Z')
// Three to a millisecond, so batches end in the middle of a tie.
for (let i = 0; i < 12_345; i++) {
  add(`id-${String(i).padStart(5, '0')}`, new Date(start + Math.floor(i / 3)).toISOString(), {
    entityId: `e${i}`
  })
}
db.exec('COMMIT')
check('it says how many', await exportAuditLogCsv(file), 12_345)
check('one line each, and the header', lines().length, 12_346)
check('none twice', new Set(lines()).size, 12_346)
check('newest first', lines()[1].includes('"e12344"'), true)

console.log('\nEntries logged while it is being written do not shift the rest')
const running = exportAuditLogCsv(file)
for (let i = 0; i < 5; i++) {
  add(`new-${i}`, new Date(start + 90_000_000 + i).toISOString(), { entityId: `new${i}` })
}
await running
check('no old entry repeated', new Set(lines()).size, lines().length)
check('or missing', lines().filter((l) => /"e\d+"/.test(l)).length, 12_345)

console.log('\nThe filters on the screen apply')
db.exec('DELETE FROM audit_log')
add('x1', '2026-12-24T18:29:59.000Z', { details: { reason: 'He said "no", twice' } })
add('x2', '2026-12-24T18:30:00.000Z', { action: 'USER_LOGOUT' })
add('x3', '2026-12-24 19:00:00', { action: 'USER_LOGOUT' })
check('action', await exportAuditLogCsv(file, { action: 'USER_LOGOUT' }), 2)
check('search', await exportAuditLogCsv(file, { search: 'twice' }), 1)
check(
  'quotes are escaped',
  lines()[1].endsWith(`"{""reason"":""He said \\""no\\"", twice""}"`),
  true
)

console.log('\nA file that cannot be finished is not left behind')
const failing = { prepare: db.prepare.bind(db) }
globalThis.__db = {
  prepare: (sql) =>
    sql.includes('(timestamp, id) <') ? { all: () => boom() } : failing.prepare(sql)
}
const boom = () => {
  throw new Error('disk I/O error')
}
const error = await exportAuditLogCsv(file).catch((e) => e.message)
check('the error is passed on', error, 'disk I/O error')
check('no half-written log', fs.existsSync(file), false)
globalThis.__db = db

if (COLOMBO) {
  console.log('\nTimes and dates are the shop’s, not UTC')
  await exportAuditLogCsv(file)
  const times = lines()
    .slice(1)
    .map((l) => l.split(',')[0])
  check('23:59:59 is still the 24th', times.includes('"2026-12-24 23:59:59"'), true)
  check('midnight is the 25th', times.includes('"2026-12-25 00:00:00"'), true)
  check('an entry from before ISO times too', times.includes('"2026-12-25 00:30:00"'), true)

  // 02:00 on Christmas Day in Colombo; still the 24th in UTC.
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-24T20:30:00.000Z') })
  check('the file name', auditCsvFileName(), 'audit-log-2026-12-25.csv')
  mock.timers.reset()
}

fs.rmSync(work, { recursive: true, force: true })

console.log(`\n${pass}/${pass + failures.length} passed`)
if (failures.length) {
  console.log('failed:\n  ' + failures.join('\n  '))
  process.exit(1)
}
