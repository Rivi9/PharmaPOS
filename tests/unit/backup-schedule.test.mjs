/* eslint-disable @typescript-eslint/explicit-function-return-type -- plain .mjs, no annotations */
// Unit test for the backup safety logic that needs no Electron: catch-up dates,
// the header warning, reading archives, startup errors and the Squirrel hooks.
//
// Catch-up used to need a full 24 hours since the last backup, so a shop that
// opened ten minutes earlier than the day before got no backup that day.
//
// Re-runs itself under Asia/Colombo (UTC+5:30) where TZ can be set, so a local
// date and a UTC date really differ.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const ZONE = 'Asia/Colombo'
if (process.platform !== 'win32' && process.env.TZ !== ZONE) {
  const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], {
    stdio: 'inherit',
    env: { ...process.env, TZ: ZONE, NODE_TEST_CONTEXT: '' }
  })
  process.exit(r.status ?? 1)
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'pharmapos-backup-test-'))
after(() => fs.rmSync(work, { recursive: true, force: true }))

const fromRoot = createRequire(path.join(ROOT, 'package.json'))
fromRoot('esbuild').buildSync({
  entryPoints: {
    schedule: path.join(ROOT, 'src/shared/backup-schedule.ts'),
    archive: path.join(ROOT, 'src/main/services/backup/archive.ts'),
    problem: path.join(ROOT, 'src/main/startup-problem.ts'),
    squirrel: path.join(ROOT, 'src/main/squirrel-command.ts'),
    connection: path.join(ROOT, 'src/main/db/connection.ts')
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outdir: work,
  logLevel: 'error'
})
const load = createRequire(path.join(work, 'x.js'))
const { isBackupMissed, lastScheduledRun, backupProblem } = load('./schedule.js')
const { readArchiveEntry, writeArchive } = load('./archive.js')
const { classifyStartupError, startupMessage } = load('./problem.js')
const { squirrelHook } = load('./squirrel.js')
const { configureConnection } = load('./connection.js')

const DAILY = { frequency: 'daily', hour: 2, minute: 0 }
/** A local date-time, stored the way the scheduler stores it. */
const at = (y, mo, d, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi)
const missed = (last, now, schedule = DAILY) =>
  isBackupMissed(last instanceof Date ? last.toISOString() : last, schedule, now)

test('a backup is due the next day even when 24 hours have not passed', () => {
  assert.equal(missed(at(2026, 3, 10, 9, 10), at(2026, 3, 11, 9, 0)), true)
  assert.equal(missed(at(2026, 3, 10, 23, 55), at(2026, 3, 11, 8, 0)), true)
})

test('one backup a day is enough', () => {
  assert.equal(missed(at(2026, 3, 11, 9, 0), at(2026, 3, 11, 20, 0)), false)
  // 01:00 local is still "yesterday" in UTC; the shop's calendar is what counts.
  assert.equal(missed(at(2026, 3, 11, 1, 0), at(2026, 3, 11, 9, 0)), false)
})

test('a till left on overnight waits for the scheduled time', () => {
  const last = at(2026, 3, 10, 9, 0)
  assert.equal(missed(last, at(2026, 3, 11, 0, 30)), false)
  assert.equal(missed(last, at(2026, 3, 11, 2, 1)), true)
})

test('no backup, or an unreadable date, counts as missed', () => {
  const now = at(2026, 3, 11, 9)
  for (const last of [undefined, null, '', 'not a date']) assert.equal(missed(last, now), true)
})

test('a last backup dated in the future counts as missed', () => {
  assert.equal(missed(at(2027, 1, 1, 9), at(2026, 3, 11, 9)), true)
  assert.equal(missed(at(2026, 3, 12, 0, 5), at(2026, 3, 11, 9)), true)
})

test('weekly and monthly schedules look back to their own last run', () => {
  const weekly = { ...DAILY, frequency: 'weekly' }
  // Wed 11 March 2026; the last weekly run was Sunday the 8th.
  const now = at(2026, 3, 11, 9)
  assert.equal(lastScheduledRun(weekly, now).getTime(), at(2026, 3, 8, 2).getTime())
  assert.equal(missed(at(2026, 3, 8, 9), now, weekly), false)
  assert.equal(missed(at(2026, 3, 7, 9), now, weekly), true)
  // Sunday, before the run is due.
  assert.equal(missed(at(2026, 3, 1, 9), at(2026, 3, 8, 1), weekly), false)

  const monthly = { ...DAILY, frequency: 'monthly' }
  assert.equal(missed(at(2026, 3, 1, 9), now, monthly), false)
  assert.equal(missed(at(2026, 2, 28, 9), now, monthly), true)
  assert.equal(missed(at(2025, 12, 1, 9), at(2026, 1, 1, 1), monthly), false)
})

test('the header warns about a failure, or no good backup for 48 hours', () => {
  const now = at(2026, 3, 11, 9)
  const status = (last, lastError = null) => ({
    lastBackup: last?.toISOString() ?? null,
    lastError
  })
  assert.equal(backupProblem(status(at(2026, 3, 9, 10)), now), null)
  assert.equal(backupProblem(status(at(2026, 3, 9, 8)), now), 'stale')
  assert.equal(backupProblem(status(null), now), 'stale')
  assert.equal(backupProblem(status(at(2026, 3, 11, 8), 'disk full'), now), 'failed')
})

test('an archive we write reads back intact', async () => {
  const db = path.join(work, 'a.db')
  const meta = path.join(work, 'metadata.json')
  fs.writeFileSync(db, Buffer.alloc(70_000, 'pharmacy'))
  fs.writeFileSync(meta, '{"version":"1.0"}')
  const zip = path.join(work, 'good.zip')
  await writeArchive(zip, [
    { path: db, name: 'database.db' },
    { path: meta, name: 'metadata.json' }
  ])

  const bytes = fs.readFileSync(zip)
  const database = readArchiveEntry(bytes, ['database.db', 'pharmapos.db'])
  assert.equal(database.intact, true)
  assert.deepEqual(database.data, fs.readFileSync(db))
  // This is the entry archive.append() used to break.
  const metadata = readArchiveEntry(bytes, ['metadata.json'])
  assert.equal(metadata.intact, true)
  assert.equal(metadata.data.toString(), '{"version":"1.0"}')
  assert.equal(readArchiveEntry(bytes, ['nothing.txt']), null)
})

test('the database comes out of an old archive with the broken metadata entry', async () => {
  const db = path.join(work, 'old.db')
  fs.writeFileSync(db, Buffer.alloc(70_000, 'pharmacy'))
  const zip = path.join(work, 'old.zip')
  await new Promise((resolve, reject) => {
    const archive = fromRoot('archiver')('zip', { zlib: { level: 9 } })
    const output = fs.createWriteStream(zip)
    output.on('close', resolve)
    archive.on('error', reject)
    archive.pipe(output)
    archive.file(db, { name: 'database.db' })
    archive.append('{"version":"1.0"}', { name: 'metadata.json' })
    archive.finalize()
  })

  const bytes = fs.readFileSync(zip)
  assert.equal(readArchiveEntry(bytes, ['metadata.json']).intact, false, 'fixture must be broken')
  const database = readArchiveEntry(bytes, ['database.db'])
  assert.equal(database.intact, true)
  assert.deepEqual(database.data, fs.readFileSync(db))
})

test('a damaged archive is an error, never a hang or a wrong database', async () => {
  const db = path.join(work, 'b.db')
  fs.writeFileSync(db, Buffer.alloc(70_000, 'pharmacy'))
  const zip = path.join(work, 'b.zip')
  await writeArchive(zip, [{ path: db, name: 'database.db' }])
  const bytes = fs.readFileSync(zip)

  assert.throws(
    () => readArchiveEntry(bytes.subarray(0, bytes.length - 30), ['database.db']),
    /damaged/
  )
  assert.throws(() => readArchiveEntry(Buffer.from('hello'), ['database.db']), /damaged/)
  assert.throws(() => readArchiveEntry(Buffer.alloc(0), ['database.db']), /damaged/)
  await assert.rejects(writeArchive(path.join(work, 'c.zip'), [{ path: `${db}.gone`, name: 'x' }]))
})

test('startup errors are sorted by what can fix them', () => {
  const sound = () => true
  const kind = (code, isSound = sound) =>
    classifyStartupError(Object.assign(new Error('x'), { code }), isSound)

  for (const code of ['SQLITE_CORRUPT', 'SQLITE_CORRUPT_INDEX', 'SQLITE_NOTADB', 'DATABASE_LOST']) {
    assert.equal(kind(code), 'damaged', code)
  }
  assert.equal(kind('DATABASE_TOO_NEW'), 'newer')
  assert.equal(kind('SQLITE_FULL'), 'disk-full')
  assert.equal(kind('ENOSPC'), 'disk-full')
  for (const code of ['SQLITE_BUSY', 'SQLITE_CANTOPEN', 'SQLITE_READONLY_DBMOVED', 'EACCES']) {
    assert.equal(kind(code), 'unreadable', code)
  }
  // Nothing in the error itself: the state of the file decides.
  assert.equal(
    classifyStartupError(new Error('no such table: users'), () => false),
    'damaged'
  )
  assert.equal(classifyStartupError(new Error('boom'), sound), 'unknown')
  assert.equal(classifyStartupError(undefined, sound), 'unknown')
  // Only a damaged database is ever described as one.
  for (const problem of ['newer', 'disk-full', 'unreadable', 'unknown']) {
    assert.doesNotMatch(startupMessage(problem).detail, /damaged/)
  }
})

test('--squirrel-firstrun opens the app; the other hooks do not', () => {
  const hook = (arg, platform = 'win32') =>
    squirrelHook(arg ? ['PharmaPOS.exe', arg] : ['PharmaPOS.exe'], platform)
  assert.equal(hook('--squirrel-firstrun'), null)
  assert.equal(hook('--squirrel-install'), '--squirrel-install')
  assert.equal(hook('--squirrel-updated'), '--squirrel-updated')
  assert.equal(hook('--squirrel-uninstall'), '--squirrel-uninstall')
  assert.equal(hook('--squirrel-obsolete'), '--squirrel-obsolete')
  assert.equal(hook(undefined), null)
  assert.equal(hook('--squirrel-install', 'darwin'), null)
})

test('the live connection waits for the disk on every commit', () => {
  const db = new DatabaseSync(path.join(work, 'pragma.db'))
  db.exec('PRAGMA synchronous = NORMAL')
  configureConnection({ pragma: (source) => db.exec(`PRAGMA ${source}`) })
  const value = (name) => Object.values(db.prepare(`PRAGMA ${name}`).get())[0]
  assert.equal(value('synchronous'), 2) // FULL
  assert.equal(value('journal_mode'), 'wal')
  assert.equal(value('foreign_keys'), 1)
  db.close()
})
