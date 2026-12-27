/* eslint-disable @typescript-eslint/explicit-function-return-type -- plain .mjs, no annotations */
// Unit test for the OCPD-LED8 pole display: the formatter, and reconnecting.
//
// Run with:  npm run test:pole
//
// The pole display is the pharmacy's only customer-facing output, and it has
// exactly eight digit positions. `ESC Q A` accepts only 0-9, '-' and '.', so an
// over-long string is either truncated by the panel or ignored — either way the
// customer is shown a number that is not the price.
//
// The second half drives the reconnect with a fake serial port and a fake clock: a
// knocked cable used to leave the panel dark until someone opened Settings.
//
// esbuild (already present via Vite) bundles the module with `serialport`, the
// database and the logger stubbed, so this runs on plain Node with no native modules.

import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { mock } from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'pharmapos-pole-test-'))
const outFile = path.join(work, 'pole-display.js')

// bin/esbuild is a JS shim on Windows but the native binary on macOS/Linux.
const ESBUILD = path.join(ROOT, 'node_modules/esbuild/bin/esbuild')
const esbuildIsJs = fs.readFileSync(ESBUILD).subarray(0, 2).toString() === '#!'

execFileSync(
  esbuildIsJs ? process.execPath : ESBUILD,
  [
    ...(esbuildIsJs ? [ESBUILD] : []),
    path.join(ROOT, 'src/main/services/pole-display.ts'),
    '--bundle',
    '--platform=node',
    '--format=cjs',
    // Stubbed: the real serialport is a native module, and nothing here opens a port.
    '--external:serialport',
    '--external:./logging/logger',
    '--external:./database',
    `--outfile=${outFile}`
  ],
  { stdio: ['ignore', 'ignore', 'inherit'] }
)

fs.mkdirSync(path.join(work, 'logging'), { recursive: true })
fs.writeFileSync(
  path.join(work, 'logging', 'logger.js'),
  'exports.logInfo=(...a)=>globalThis.__log.push(a);exports.logError=exports.logInfo\n'
)
fs.writeFileSync(
  path.join(work, 'database.js'),
  `exports.getDatabase = () => ({
    prepare: () => ({ get: (key) => ({ value: globalThis.__settings[key] ?? null }) })
  })\n`
)
// `serialport` is resolved from node_modules; point it at the stub via a local dir.
const nm = path.join(work, 'node_modules', 'serialport')
fs.mkdirSync(nm, { recursive: true })
fs.writeFileSync(
  path.join(nm, 'package.json'),
  JSON.stringify({ name: 'serialport', main: 'index.js' })
)
fs.writeFileSync(path.join(nm, 'index.js'), 'exports.SerialPort = globalThis.__FakePort\n')

globalThis.__log = []
globalThis.__settings = {}

/** The adapters plugged in at the moment, by port name. */
const plugged = new Set()
/** Every port object ever made, in order. */
const ports = []

/** Behaves as serialport 13 does: opens and closes later, never inside the call. */
globalThis.__FakePort = class extends EventEmitter {
  isOpen = false
  reading = false
  written = []
  constructor({ path: name, baudRate }, onOpen) {
    super()
    this.name = name
    this.baudRate = baudRate
    ports.push(this)
    queueMicrotask(() => {
      if (!plugged.has(name)) return onOpen(new Error(`Opening ${name}: File not found`))
      if (ports.some((p) => p !== this && p.isOpen && p.name === name)) {
        return onOpen(new Error(`Opening ${name}: Access denied`))
      }
      this.isOpen = true
      onOpen(null)
    })
  }
  write(bytes, done) {
    this.written.push(bytes.toString('latin1'))
    done?.(null)
  }
  resume() {
    this.reading = true
  }
  close(done) {
    this.isOpen = false
    queueMicrotask(() => {
      this.emit('close', null)
      done?.(null)
    })
  }
  destroy() {
    this.isOpen = false
  }
  /** The adapter is pulled out: the pending read fails and the port closes itself. */
  unplug() {
    plugged.delete(this.name)
    this.isOpen = false
    this.emit('close', new Error('Reading from COM port: Operation aborted'))
  }
}

const require_ = createRequire(path.join(work, 'x.js'))
const { formatForDisplay, openDisplay, closeDisplay, isConnected, getStatus } =
  require_('./pole-display.js')

let pass = 0
const failures = []
const check = (name, actual, expected) => {
  if (actual === expected) {
    pass++
    console.log(`  ok   ${name} → ${actual}`)
  } else {
    failures.push(name)
    console.log(`  FAIL ${name} → got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`)
  }
}

console.log('\nAmounts that fit the eight digits')
check('0', formatForDisplay(0), '0.00')
check('25.5', formatForDisplay(25.5), '25.50')
check('1234.56', formatForDisplay(1234.56), '1234.56')
// Six digits + two decimals is exactly eight positions.
check('999999.99', formatForDisplay(999999.99), '999999.99')

console.log('\nToo long with decimals — whole rupees are still the right amount')
check('1000000 (7 digits + 2dp = 9)', formatForDisplay(1000000), '1000000')
check('12345678.99', formatForDisplay(12345678.99), '12345679')

console.log('\nToo long even without decimals — dashes, never a wrong number')
check('123456789', formatForDisplay(123456789), '--------')
check('Infinity', formatForDisplay(Infinity), '--------')
check('NaN', formatForDisplay(NaN), '--------')

console.log('\nOnly characters the panel accepts (0-9, - and .)')
for (const value of [0, 25.5, 999999.99, 1000000, 123456789, NaN]) {
  const out = formatForDisplay(value)
  check(`charset of ${value}`, /^[0-9.-]+$/.test(out), true)
  check(`digit positions of ${value} <= 8`, out.replace(/[^0-9]/g, '').length <= 8, true)
}

console.log('\nNegative change (a refund handed back) still renders')
check('-45.5', formatForDisplay(-45.5), '-45.50')

// ── Reconnecting ──────────────────────────────────────────────────────────────

mock.timers.enable({ apis: ['setTimeout', 'Date'] })
/** Let the promises settle, then move the clock on, then let them settle again. */
const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}
const after = async (ms) => {
  await settle()
  mock.timers.tick(ms)
  await settle()
}
const live = () => ports.at(-1)

console.log('\nA knocked cable comes back by itself')
globalThis.__settings = { display_port: 'COM3', display_baud_rate: '1200' }
plugged.add('COM3')
await openDisplay('COM3', 1200)
check('connected', isConnected(), true)
check('reads, so a pulled cable is noticed without waiting for a scan', live().reading, true)

await after(60_000)
globalThis.__log = []
live().unplug()
check('knows it is gone', isConnected(), false)
await after(60 * 60_000)
await after(60 * 60_000)
await after(60 * 60_000)
check('one line in the log, however long it is away', globalThis.__log.length, 1)
check('still not connected', isConnected(), false)

plugged.add('COM3')
await after(30_000)
check('reconnected within 30 seconds of being plugged in', isConnected(), true)
check('at the saved baud rate', getStatus().baudRate, 1200)
check('and says so once', globalThis.__log.length, 2)
check('the panel starts from 0.00, not a stale total', live().written.length, 1)

console.log('\nThe wait grows: 2, 5, 10, then 30 seconds')
await after(60_000)
live().unplug()
const before = ports.length
for (const [ms, attempts] of [
  [1_999, 0],
  [1, 1],
  [4_999, 1],
  [1, 2],
  [10_000, 3],
  [29_999, 3],
  [1, 4],
  [30_000, 5]
]) {
  await after(ms)
  check(`${attempts} tries`, ports.length - before, attempts)
}

console.log('\nAn error that leaves the port open does not lock us out of it')
plugged.add('COM3')
await after(30_000)
await after(60_000)
const stuck = live()
stuck.emit('error', new Error('Unknown error code 22'))
check('our own handle is closed', stuck.isOpen, false)
await after(2_000)
check('so the retry can open the port', isConnected(), true)

console.log('\nA loose plug that keeps dropping backs off, and is logged once')
await after(60_000)
globalThis.__log = []
const firstDrop = ports.length
for (let i = 0; i < 100; i++) {
  if (isConnected()) {
    live().unplug()
    plugged.add('COM3')
  }
  await after(5_000)
}
check('tries in 500 seconds', ports.length - firstDrop <= 20, true)
check('lines in the log', globalThis.__log.length <= 3, true)
await after(60_000)
check('and it still ends up connected', isConnected(), true)

console.log('\nDisconnect means disconnected')
await closeDisplay()
const afterClose = ports.length
await after(60 * 60_000)
check('no retry after a deliberate disconnect', ports.length, afterClose)
live().unplug()
await after(60_000)
check('nor when the cable is then pulled', ports.length, afterClose)

console.log('\nNot plugged in yet when the till starts')
let refused = ''
await openDisplay('COM3', 1200).catch((e) => (refused = e.message))
check('the caller is told', refused.includes('File not found'), true)
plugged.add('COM3')
await after(2_000)
check('and it connects once it appears', isConnected(), true)
await closeDisplay()

console.log('\nNo display configured: no retries')
globalThis.__settings = { display_port: '' }
await openDisplay('COM9').catch(() => {})
const unconfigured = ports.length
await after(60 * 60_000)
await after(60 * 60_000)
check('nothing more was opened', ports.length, unconfigured)

console.log('\nDisconnecting while an attempt is under way')
globalThis.__settings = { display_port: 'COM3' }
const half = openDisplay('COM3')
await closeDisplay()
await half
await settle()
check('leaves it closed', isConnected(), false)
check('and the port free', ports.filter((p) => p.isOpen).length, 0)

fs.rmSync(work, { recursive: true, force: true })

console.log(`\n${pass}/${pass + failures.length} passed`)
if (failures.length) {
  console.log('failed:\n  ' + failures.join('\n  '))
  process.exit(1)
}
