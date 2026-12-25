/* eslint-disable @typescript-eslint/explicit-function-return-type -- plain .mjs, no annotations */
// Unit test for the local-date helpers.
//
// Run with:  npm run test:dates
//
// M21: `new Date().toISOString().split('T')[0]` yields the UTC date. The shop
// runs at UTC+5:30, so stock received at 02:00 local was dated the previous day
// and every date-bounded report shifted its boundary by 5h30m — a monthly VAT
// return excluded 00:00–05:29 on the first and included it in the next month.

import { execFileSync, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// Under the shop's own timezone where TZ can be set this way, so that reading a UTC
// timestamp as local, or a local date as UTC, really gives a different answer.
if (process.platform !== 'win32' && process.env.TZ !== 'Asia/Colombo') {
  const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], {
    stdio: 'inherit',
    env: { ...process.env, TZ: 'Asia/Colombo' }
  })
  process.exit(r.status ?? 1)
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'pharmapos-dates-test-'))
const outFile = path.join(work, 'dates.js')

// bin/esbuild is a JS shim on Windows but the native binary on macOS/Linux.
const ESBUILD = path.join(ROOT, 'node_modules/esbuild/bin/esbuild')
const esbuildIsJs = fs.readFileSync(ESBUILD).subarray(0, 2).toString() === '#!'

execFileSync(
  esbuildIsJs ? process.execPath : ESBUILD,
  [
    ...(esbuildIsJs ? [ESBUILD] : []),
    path.join(ROOT, 'src/shared/dates.ts'),
    '--bundle',
    '--platform=node',
    '--format=cjs',
    `--outfile=${outFile}`
  ],
  { stdio: ['ignore', 'ignore', 'inherit'] }
)

const require_ = createRequire(path.join(work, 'x.js'))
const {
  localDateString,
  localDateOffset,
  daysUntil,
  parseStoredDate,
  formatDisplayDate,
  formatDisplayDateTime,
  localDaysBetween,
  utcBoundsOfLocalDays
} = require_('./dates.js')

let pass = 0
const failures = []
const check = (name, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (ok) {
    pass++
    console.log(`  ok   ${name} → ${JSON.stringify(actual)}`)
  } else {
    failures.push(name)
    console.log(`  FAIL ${name} → got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`)
  }
}

console.log('\nA local date is the date on the wall, not in UTC')
// 02:00 local. In any timezone ahead of UTC this is still "the 15th" locally,
// while toISOString() would report the 14th.
const earlyMorning = new Date(2026, 2, 15, 2, 0, 0)
check('02:00 on 15 March', localDateString(earlyMorning), '2026-03-15')
check('23:30 on 15 March', localDateString(new Date(2026, 2, 15, 23, 30)), '2026-03-15')
check('midnight exactly', localDateString(new Date(2026, 2, 15, 0, 0, 0)), '2026-03-15')

console.log('\nIt disagrees with the UTC form when it should')
const utcForm = earlyMorning.toISOString().split('T')[0]
const offsetMinutes = earlyMorning.getTimezoneOffset()
check(
  offsetMinutes < 0
    ? 'ahead of UTC: local date differs from the UTC date at 02:00'
    : 'at or behind UTC: the two agree at 02:00',
  localDateString(earlyMorning) !== utcForm,
  offsetMinutes < 0
)

console.log('\nZero padding, because these are compared as strings in SQL')
check('single-digit month and day', localDateString(new Date(2026, 0, 5)), '2026-01-05')

console.log('\nOffsets move whole local days, across month and year ends')
check('yesterday from 1 March', localDateOffset(-1, new Date(2026, 2, 1, 12)), '2026-02-28')
check('30 days back from 15 March', localDateOffset(-30, new Date(2026, 2, 15, 12)), '2026-02-13')
check('tomorrow from 31 December', localDateOffset(1, new Date(2026, 11, 31, 12)), '2027-01-01')
check('leap day exists in 2028', localDateOffset(-1, new Date(2028, 2, 1, 12)), '2028-02-29')

console.log('\ndaysUntil counts calendar days, so "expires today" can happen (L9)')
const noon = new Date(2026, 2, 15, 12, 0, 0)
check('today', daysUntil('2026-03-15', noon), 0)
check('tomorrow', daysUntil('2026-03-16', noon), 1)
check('yesterday', daysUntil('2026-03-14', noon), -1)
check('30 days out', daysUntil('2026-04-14', noon), 30)
// Late in the evening the answer must not slip by a day.
check('today, seen at 23:59', daysUntil('2026-03-15', new Date(2026, 2, 15, 23, 59)), 0)
check('today, seen at 00:01', daysUntil('2026-03-15', new Date(2026, 2, 15, 0, 1)), 0)
check('full ISO timestamp accepted', daysUntil('2026-03-16T00:00:00.000Z', noon), 1)
check('rubbish returns null', daysUntil('not-a-date', noon), null)
check('empty returns null', daysUntil('', noon), null)

console.log('\nOne way to show a date, whatever shape it was stored in')
// 11:59 PM on 24 December, local. In Colombo that is 18:29 UTC.
const lateEvening = new Date(2026, 11, 24, 23, 59)
const asIso = lateEvening.toISOString()
const asSqlite = asIso.slice(0, 19).replace('T', ' ')
check('a local date', formatDisplayDate('2026-12-24'), '24 Dec 2026')
check('an ISO timestamp', formatDisplayDate(asIso), '24 Dec 2026')
check('SQLite UTC text', formatDisplayDate(asSqlite), '24 Dec 2026')
check('a Date', formatDisplayDate(lateEvening), '24 Dec 2026')
check('ISO, with its time', formatDisplayDateTime(asIso), '24 Dec 2026, 11:59 PM')
check('SQLite, with its time', formatDisplayDateTime(asSqlite), '24 Dec 2026, 11:59 PM')
check('a Date, with its time', formatDisplayDateTime(lateEvening), '24 Dec 2026, 11:59 PM')
check('a bare date has no time to show', formatDisplayDateTime('2026-12-24'), '24 Dec 2026')
check(
  'just after midnight, the previous day in UTC',
  formatDisplayDateTime(new Date(2026, 11, 25, 0, 5).toISOString()),
  '25 Dec 2026, 12:05 AM'
)
check('noon', formatDisplayDateTime(new Date(2026, 11, 25, 12, 0)), '25 Dec 2026, 12:00 PM')
check('no padding on the day', formatDisplayDate('2026-03-01'), '1 Mar 2026')
if (offsetMinutes === -330) {
  check(
    '18:29 UTC is 11:59 PM here',
    formatDisplayDateTime('2026-12-24 18:29:00'),
    '24 Dec 2026, 11:59 PM'
  )
  check('18:31 UTC is tomorrow here', formatDisplayDate('2026-12-24 18:31:00'), '25 Dec 2026')
}
check(
  'nothing stored',
  [formatDisplayDate(null), formatDisplayDate(''), formatDisplayDateTime()],
  ['', '', '']
)
check('not a date: left as it is', formatDisplayDateTime('unknown'), 'unknown')
check(
  'with seconds, for the audit log',
  formatDisplayDateTime(new Date(2026, 11, 24, 0, 5, 9), { seconds: true }),
  '24 Dec 2026, 12:05:09 AM'
)
check('an invalid Date', formatDisplayDateTime(new Date(NaN)), '')

console.log('\nStored timestamps are UTC unless they say otherwise')
check('SQLite text and ISO are the same instant', parseStoredDate(asSqlite), parseStoredDate(asIso))
check(
  'an explicit offset is kept',
  parseStoredDate('2026-12-24T23:59:00+05:30'),
  new Date(Date.UTC(2026, 11, 24, 18, 29))
)
check('rubbish', parseStoredDate('24/12/2026'), null)

console.log('\nA run of local days, as days and as UTC instants')
check('across a year end', localDaysBetween('2026-12-30', '2027-01-02'), [
  '2026-12-30',
  '2026-12-31',
  '2027-01-01',
  '2027-01-02'
])
check('one day', localDaysBetween('2026-12-24', '2026-12-24'), ['2026-12-24'])
check(
  'backwards, or not dates',
  [localDaysBetween('2026-12-25', '2026-12-24'), localDaysBetween('x', 'y')],
  [[], []]
)
check(
  'midnight to midnight',
  Object.values(utcBoundsOfLocalDays('2026-12-24', '2026-12-25')).map((t) => new Date(`${t}Z`)),
  [new Date(2026, 11, 24), new Date(2026, 11, 26)]
)
if (offsetMinutes === -330) {
  check('in Colombo', utcBoundsOfLocalDays('2026-12-24', '2026-12-24'), {
    from: '2026-12-23T18:30:00',
    to: '2026-12-24T18:30:00'
  })
}

fs.rmSync(work, { recursive: true, force: true })

console.log(`\n${pass}/${pass + failures.length} passed`)
if (failures.length) {
  console.log('failed:\n  ' + failures.join('\n  '))
  process.exit(1)
}
