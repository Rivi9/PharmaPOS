/* eslint-disable @typescript-eslint/explicit-function-return-type -- plain .mjs, no annotations */
// Unit test for telling a barcode scanner from a person typing.
//
// Run with:  node tests/unit/scan-detector.test.mjs
//
// A scanner is a keyboard. The old guard looked at one gap (30 ms), so the first
// digit of every scan passed it, and a scanner sending at 15-20 ms with some
// jitter could pass it in the middle. The detector judges a whole run of keys.

import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'pharmapos-scan-test-'))

createRequire(path.join(ROOT, 'package.json'))('esbuild').buildSync({
  entryPoints: { detector: path.join(ROOT, 'src/renderer/src/lib/scan-detector.ts') },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outdir: work,
  logLevel: 'error'
})

const { ScanDetector } = createRequire(path.join(work, 'x.js'))('./detector.js')

let pass = 0
const failures = []
const check = (name, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (ok) {
    pass++
    console.log(`  ok   ${name}`)
  } else {
    failures.push(name)
    console.log(`  FAIL ${name} → got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`)
  }
}

/** A detector on a fake clock. `type` returns one letter per key: s, p, c or S. */
const till = () => {
  const detector = new ScanDetector()
  const codes = []
  let now = 10_000
  const letters = { start: 's', pass: 'p', capture: 'c', scan: 'S' }
  const press = (key, gap) => {
    now += gap
    const verdict = detector.key(key, now)
    if (verdict.kind === 'scan') codes.push(verdict.code)
    return letters[verdict.kind]
  }
  /** `gaps` is one number, or a list used in turn. */
  const type = (keys, gaps) => {
    const list = Array.isArray(gaps) ? gaps : [gaps]
    return [...keys].map((key, i) => press(key, list[i % list.length])).join('')
  }
  return { press, type, codes, wait: (ms) => (now += ms) }
}
const CODE = '4791234567890'
const enter = ['Enter']

console.log('\nScanner speeds')
for (const [name, gaps] of [
  ['3 ms per key', 3],
  ['15 ms per key', 15],
  ['20 ms per key', 20],
  ['20 ms with jitter', [12, 30, 18, 25, 14]],
  // Windows stamps messages from a 15.6 ms tick, so gaps come out as 0, 16 or 31.
  ['20 ms on a 15.6 ms clock', [16, 31, 16, 16, 31]],
  ['3 ms on a 15.6 ms clock', [0, 0, 16, 0, 0]]
]) {
  const t = till()
  check(
    `${name}: first three pass, the rest is captured`,
    t.type(CODE, gaps),
    'spp' + 'c'.repeat(10)
  )
  check(`${name}: Enter completes it`, t.type(enter, gaps), 'S')
  check(`${name}: whole code`, t.codes, [CODE])
}

{
  const t = till()
  t.type([...'PARA500', 'Enter'], 15)
  t.wait(400)
  t.type([...'ab-1 x', 'Enter'], 15)
  check('letters, dashes and spaces are part of a code', t.codes, ['PARA500', 'ab-1 x'])
}
{
  const t = till()
  t.type(['Shift', 'P', 'Shift', 'A', 'Shift', 'R', 'A', '5', 'Enter'], 5)
  check('Shift presses inside a scan are ignored', t.codes, ['PARA5'])
}
{
  const t = till()
  check('a three-character code is recognised at Enter', t.type([...'A12', 'Enter'], 10), 'sppS')
  check('three-character code', t.codes, ['A12'])
}

console.log('\nPeople')
for (const gap of [45, 60, 90, 120, 250]) {
  const t = till()
  t.type([...'azithromycin 500', 'Enter'], gap)
  check(`typing at ${gap} ms is never a scan`, t.codes, [])
}
{
  const t = till()
  check('nothing typed at 45 ms is captured', /c|S/.test(t.type('azithromycin', 45)), false)
  // "th" rolled together, the rest at normal speed.
  check(
    'two keys rolled together',
    t.type([...'azithro', 'Enter'], [90, 90, 90, 90, 18, 90]),
    'sssspssp'
  )
  t.wait(300)
  check(
    'three keys rolled together',
    /c|S/.test(t.type([...'azithro', 'Enter'], [90, 20, 20, 90, 90])),
    false
  )
  check('no codes', t.codes, [])
}
{
  const t = till()
  check('Enter alone', t.type(enter, 500), 'p')
  check('a quantity and a quick Enter', t.type(['1', '2', 'Enter'], [300, 60, 40]), 'ssp')
  check('one digit and Enter at machine speed', t.type(['5', 'Enter'], [300, 3]), 'sp')
}

console.log('\nTyping and scanning together')
{
  const t = till()
  t.type('pan', 90)
  t.wait(200)
  t.type([...CODE, 'Enter'], 3)
  check('leftover text is not part of the code', t.codes, [CODE])
}
for (const pause of [20, 100]) {
  const t = till()
  t.type([...'PARA500', 'Enter'], 3)
  t.wait(pause)
  t.type([...CODE, 'Enter'], 3)
  check(`two scans ${pause} ms apart`, t.codes, ['PARA500', CODE])
}
{
  const t = till()
  t.type('479123', 15)
  t.press('4', 90)
  t.type([...'567890', 'Enter'], 15)
  check('one 90 ms hiccup does not cut the code in half', t.codes, [CODE])
}
{
  const t = till()
  t.type('479123', 3)
  check('a late Enter still completes the scan', t.press('Enter', 120), 'S')
}
{
  const t = till()
  t.type('479123', 3)
  check('an Enter pressed by hand afterwards does not', t.press('Enter', 400), 'p')
  check('no codes', t.codes, [])
}
{
  const t = till()
  t.type('01479', 3)
  check('a control key in mid-scan is swallowed', t.press('F8', 3), 'c')
  t.type([...'123', 'Enter'], 3)
  check('and the scan goes on', t.codes, ['01479123'])
  check('the same key by hand passes', t.press('F8', 500), 'p')
}
{
  const t = till()
  t.type('12', 60)
  check('Backspace ends a run', t.type(['Backspace', '3', 'Enter'], 20), 'psp')
}

console.log('\nA pause inside the first keys')
{
  const detector = new ScanDetector()
  let now = 0
  const send = (text, gap, pause = 0) => {
    now += pause
    let verdict
    for (const key of text) verdict = detector.key(key, (now += gap))
    return verdict
  }
  send('479', 3)
  const split = send([...'0012', 'Enter'], 3, 100)
  check('the scan says what came just before it', split, {
    kind: 'scan',
    code: '0012',
    previous: '479'
  })
  send('4', 3, 1000)
  send('79', 3, 100)
  const twice = send([...'0012', 'Enter'], 3, 100)
  check('across more than one pause', twice.previous, '479')
  send('12', 120, 1000)
  const typed = send([...'4790012', 'Enter'], 3, 120)
  check('typed keys are reported too; only the caller can tell', typed.previous, '12')
  send('12', 120, 1000)
  const later = send([...'4790012', 'Enter'], 3, 600)
  check('but not after a real pause', later.previous, '')
  const next = send([...'4790014', 'Enter'], 3, 20)
  check('and one scan is never the start of the next', next.previous, '')
}

fs.rmSync(work, { recursive: true, force: true })

console.log(`\n${pass}/${pass + failures.length} passed`)
if (failures.length) {
  console.log('failed:\n  ' + failures.join('\n  '))
  process.exit(1)
}
