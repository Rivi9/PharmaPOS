/* eslint-disable @typescript-eslint/explicit-function-return-type -- plain .mjs, no annotations */
// Unit test for sending to a USB printer, with a fake `usb` library.
//
// A transfer had no timeout, so a printer that stopped accepting data (paper out,
// cover open) left End Shift waiting for ever. The device was also closed before
// its interface had been released, which the library refuses, so it stayed open.
//
// And for telling "no printer was ever set up" from "the printer is not
// answering": the till stays quiet about the first and warns about the second.

import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { mock } from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'pharmapos-usb-test-'))

/** The `settings` table. */
let settings = {}
globalThis.__db = {
  prepare: (sql) => ({
    get: (key = /key = '(\w+)'/.exec(sql)?.[1]) =>
      key in settings ? { value: settings[key] } : undefined,
    run: (key, value) => {
      settings[key] = value
    }
  })
}

// ── A printer ─────────────────────────────────────────────────────────────────

const TIMED_OUT = 2

const usbInterface = (printer) => ({
  descriptor: { bInterfaceClass: 0x07 },
  isKernelDriverActive: () => false,
  claim() {
    if (printer.claimed) throw new Error('LIBUSB_ERROR_BUSY')
    printer.claimed = true
  },
  release(_closeEndpoints, done) {
    printer.busy++
    setTimeout(() => {
      printer.busy--
      printer.claimed = false
      done()
    }, 1)
  },
  endpoints: [
    { direction: 'in' },
    {
      direction: 'out',
      timeout: 0,
      transfer(data, done) {
        printer.transfers++
        printer.busy++
        const finish = (error) => {
          printer.busy--
          done(error)
        }
        if (printer.state === 'ok') {
          setTimeout(() => {
            printer.received.push(data)
            finish()
          }, printer.msPerTransfer)
        } else if (printer.state === 'broken') {
          setTimeout(() => finish(new Error('LIBUSB_TRANSFER_ERROR')), 1)
        } else if (this.timeout > 0) {
          const error = Object.assign(new Error('LIBUSB_TRANSFER_TIMED_OUT'), { errno: TIMED_OUT })
          setTimeout(() => finish(error), this.timeout)
        }
        // Stalled with no timeout waits for ever, as libusb does.
      }
    }
  ]
})

/** Follows the library's rules: see `Device::Close` and `Req` in node-usb. */
class FakePrinter {
  /** 'ok', 'stalled' (accepts nothing) or 'broken' (the transfer itself fails). */
  state = 'ok'
  msPerTransfer = 1
  received = []
  transfers = 0
  busy = 0
  claimed = false
  isOpen = false

  open() {
    this.isOpen = true
    this.interfaces = [usbInterface(this)]
  }

  close() {
    if (this.busy > 0) throw new Error("Can't close device with a pending request")
    this.isOpen = false
    this.interfaces = undefined
  }
}

let printer = null
globalThis.__usb = {
  usb: { LIBUSB_TRANSFER_TIMED_OUT: TIMED_OUT },
  findByIds: () => printer ?? undefined,
  getDeviceList: () => []
}

await createRequire(path.join(ROOT, 'package.json'))('esbuild').build({
  entryPoints: { printer: path.join(ROOT, 'src/main/services/printer/thermal-printer.ts') },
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
          usb: 'module.exports = globalThis.__usb',
          database: 'exports.getDatabase = () => globalThis.__db'
        }
        b.onResolve({ filter: /^usb$|\/database$/ }, (a) => ({
          path: path.basename(a.path),
          namespace: 'stub'
        }))
        b.onLoad({ filter: /.*/, namespace: 'stub' }, (a) => ({ contents: stubs[a.path] }))
      }
    }
  ]
})
const {
  getPrinter,
  initializePrinter,
  savePrinterConfig,
  openCashDrawer,
  PrinterNotConfiguredError
} = createRequire(path.join(work, 'x.js'))('./printer.js')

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

mock.timers.enable({ apis: ['setTimeout'] })
const settle = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve()
}
/**
 * The error a job fails with ('' for none) and how long it took, in fake
 * milliseconds; 'still waiting' if it has not finished within a minute.
 */
async function outcome(job) {
  let result = null
  job.then(
    () => (result = ''),
    (error) => (result = error.message)
  )
  await settle()
  for (let ms = 0; ms < 60_000; ms++) {
    if (result !== null) return { error: result, ms }
    mock.timers.tick(1)
    await settle()
  }
  return { error: 'still waiting', ms: Infinity }
}

console.log('\nNo printer ever set up')
const drawerError = async () => {
  const error = await openCashDrawer().then(
    () => null,
    (e) => e
  )
  return { notConfigured: error instanceof PrinterNotConfiguredError, message: error?.message }
}
check('says so', (await drawerError()).notConfigured, true)
settings = { printer_width: '48' }
initializePrinter()
check('a receipt width on its own is not a printer', (await drawerError()).notConfigured, true)

console.log('\nSet up, but unplugged')
settings = {}
savePrinterConfig({ type: 'epson', interface: 'usb', path: '1208:3598' })
check('is a fault, not "not set up"', await drawerError(), {
  notConfigured: false,
  message: 'USB printer not found (1208:3598). Is it plugged in?'
})
settings = {}
savePrinterConfig({ type: 'epson', interface: 'usb' })
check('also when it was saved with no USB address', (await drawerError()).notConfigured, false)
settings = {}
initializePrinter({ type: 'epson', interface: 'usb' })
check('also while the wizard is testing one', (await drawerError()).notConfigured, false)

console.log('\nA printer that stops accepting data')
settings = {}
savePrinterConfig({ type: 'epson', interface: 'usb', path: '1208:3598' })
printer = new FakePrinter()
printer.state = 'stalled'
const { send } = getPrinter()
const stalled = await outcome(send(Buffer.from('shift report')))
check('fails with something to do about it', /paper.*cover/.test(stalled.error), true)
check('after about 5 seconds', stalled.ms >= 5000 && stalled.ms < 5100, true)
check('and lets go of the device', [printer.claimed, printer.isOpen], [false, false])

printer.state = 'ok'
check('so the next print works', (await outcome(send(Buffer.from('again')))).error, '')
check('and arrives', Buffer.concat(printer.received).toString(), 'again')
check('and is let go of too', [printer.claimed, printer.isOpen], [false, false])

console.log('\nA transfer that fails outright')
printer.state = 'broken'
check('reports it', (await outcome(send(Buffer.from('x')))).error, 'LIBUSB_TRANSFER_ERROR')
check('and lets go of the device', [printer.claimed, printer.isOpen], [false, false])

console.log('\nA long report on a slow printer is not a stalled one')
printer = new FakePrinter()
printer.msPerTransfer = 1500
const long = Buffer.from(Array.from({ length: 10_000 }, (_, i) => i % 251))
const slow = await outcome(send(long))
check('prints, though it takes longer than the timeout', [slow.error, slow.ms > 5000], ['', true])
check('every byte, in order', Buffer.concat(printer.received).equals(long), true)

console.log('\nThe drawer kick and the receipt at the same time')
printer = new FakePrinter()
const both = [outcome(send(Buffer.from('drawer '))), outcome(send(Buffer.from('receipt')))]
check(
  'both go through',
  (await Promise.all(both)).map((o) => o.error),
  ['', '']
)
check('one after the other', Buffer.concat(printer.received).toString(), 'drawer receipt')
check('device free', [printer.claimed, printer.isOpen], [false, false])

printer = new FakePrinter()
printer.state = 'broken'
const failing = outcome(send(Buffer.from('a')))
const following = outcome(send(Buffer.from('b')))
await Promise.all([failing, following])
check('one failing does not hold up the next', printer.transfers, 2)

fs.rmSync(work, { recursive: true, force: true })

console.log(`\n${pass}/${pass + failures.length} passed`)
if (failures.length) {
  console.log('failed:\n  ' + failures.join('\n  '))
  process.exit(1)
}
