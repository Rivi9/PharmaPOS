/* eslint-disable @typescript-eslint/explicit-function-return-type -- plain .mjs, no annotations */
// Unit test for what comes out of the receipt printer: the customer's receipt on
// every paper width, and the end-of-shift report.
//
// On 58mm paper (32 columns) an item at Rs. 10,000 or more printed its price and
// total as one number, "12500.0012500.00", under a header 36 characters long. The
// shift report printed its start 5h30m early, left cash in/out off, lost "SHORT"
// from a large difference, and called a balanced drawer "Rs.0.00 OVER".

import {
  checker,
  insertProduct,
  insertRefund,
  insertSale,
  loadSources,
  openAppDb,
  runInColombo
} from './helpers/app-db.mjs'

runInColombo(import.meta.url)

const { dbIndex, receipt, formatter, sales } = await loadSources({
  dbIndex: 'src/main/db/index.ts',
  receipt: 'src/shared/receipt.ts',
  formatter: 'src/main/services/printer/receipt-formatter.ts',
  sales: 'src/main/services/sales.ts'
})
const { check, finish } = checker()
const { buildReceipt, receiptToPlainText } = receipt

const item = (product_name, quantity, unit_price) => ({
  product_name,
  quantity,
  unit_price,
  line_total: Math.round(quantity * unit_price * 100) / 100
})
function receiptLines(width, items, extra = {}) {
  const total = items.reduce((s, i) => s + i.line_total, 0)
  return buildReceipt({
    sale: {
      receipt_number: 'R-2026-000001',
      created_at: '2026-12-24T18:29:00.000Z',
      subtotal: total,
      discount_amount: 0,
      tax_amount: 0,
      total,
      payment_method: 'cash',
      cash_received: total,
      change_given: 0,
      ...extra
    },
    items,
    cashierName: 'Kamala',
    business: { name: 'Test Pharmacy', currency: 'Rs.' },
    width
  })
}
const columns = (l) => l.text.length * (l.double ? 2 : 1)

for (const width of [32, 42, 56]) {
  console.log(`\nReceipt on ${width}-column paper`)
  const small = item('Panadol', 2, 25)
  const big = item('Humira', 1, 12500)
  const huge = item('Insulin', 100, 12500.5)
  for (const [name, items] of [
    ['small amounts', [small]],
    ['Rs. 12,500 an item', [small, big]],
    ['a total of Rs. 1,250,050', [small, big, huge]]
  ]) {
    const lines = receiptLines(width, items)
    check(
      `${name}: nothing wider than the paper`,
      lines.filter((l) => columns(l) > width),
      []
    )
    const header = lines.find((l) => l.text.startsWith('Item'))
    check(`${name}: the header is exactly the width`, header.text.length, width)
    for (const i of items) {
      const row = lines.find((l) => l.text.endsWith(` ${i.line_total.toFixed(2)}`))
      check(
        `${name}: ${i.product_name}'s figures are apart`,
        row?.text.trim().split(/\s+/).slice(-3),
        [String(i.quantity), i.unit_price.toFixed(2), i.line_total.toFixed(2)]
      )
    }
    const text = receiptToPlainText(lines, width)
    check(`${name}: TOTAL in full`, /^TOTAL:/m.test(text), true)
  }
  // Whatever the length of the name, it never touches a three-digit quantity.
  const touching = Array.from({ length: width }, (_, i) => 'N'.repeat(i + 1)).filter((name) =>
    receiptLines(width, [item(name, 100, 5)]).some((l) => l.text.includes('N1'))
  )
  check('no name runs into the quantity', touching, [])
}

console.log('\nWider paper is laid out as before')
{
  const table = (width) => {
    const text = receiptLines(width, [item('Panadol', 2, 25)]).map((l) => l.text)
    const header = text.findIndex((t) => t.startsWith('Item'))
    return text.slice(header, header + 2)
  }
  check('42 columns', table(42), [
    'Item            Qty  Price(Rs.) Total(Rs.)',
    'Panadol          2        25.00      50.00'
  ])
  check('32 columns, with no room for the currency', table(32), [
    'Item        Qty    Price   Total',
    'Panadol      2     25.00   50.00'
  ])
}

console.log('\nThe date is local, whichever way the timestamp was stored')
{
  const date = (created_at) =>
    receiptLines(42, [item('Panadol', 1, 25)], { created_at }).find((l) =>
      l.text.startsWith('Date')
    ).text
  if (new Date(2026, 11, 24).getTimezoneOffset() === -330) {
    check('ISO', date('2026-12-24T18:29:00.000Z'), 'Date: 24/12/2026 23:59')
    check('SQLite', date('2026-12-24 18:29:00'), 'Date: 24/12/2026 23:59')
  }
  check('both alike', date('2026-12-24 18:29:00'), date('2026-12-24T18:29:00.000Z'))
}

// ── The shift report ──────────────────────────────────────────────────────────

/** Printed text, without the printer's control codes. */
async function shiftReport(width, { closing, movements = true } = {}) {
  const db = openAppDb(dbIndex.initDb)
  insertProduct(db, 'p1')
  const at = new Date(2026, 11, 24, 10, 0)
  const line = (total) => [{ product: 'p1', quantity: 1, total }]
  insertSale(db, { id: 'cash', at, lines: line(12000) })
  insertSale(db, { id: 'card', at, method: 'card', lines: line(3000) })
  insertSale(db, { id: 'void', at, status: 'voided', lines: line(999) })
  insertRefund(db, { id: 'r1', sale: 'cash', at, items: [['p1', 1]], total: 700 })
  insertRefund(db, { id: 'r2', sale: 'card', at, items: [['p1', 1]], total: 400, cash: 0 })
  if (movements) {
    const move = db.prepare(
      `INSERT INTO cash_movements (id, shift_id, user_id, type, amount, reason, created_at)
       VALUES (?, 'shift', 'u1', ?, ?, ?, ?)`
    )
    move.run('m1', 'in', 2000, 'Change from the bank', '2026-12-24T05:15:00.000Z')
    move.run('m2', 'out', 350, 'Tea and delivery', '2026-12-24T07:00:00.000Z')
  }
  const expected = sales.computeShiftExpectedCash('shift', 5000)
  let sent
  await formatter.printShiftReport(
    { width, send: async (buffer) => void (sent = buffer) },
    {
      shift_id: 'shift',
      user_name: 'Kamala',
      started_at: '2026-12-24 03:00:00',
      ended_at: '2026-12-24T15:00:00.000Z',
      opening_cash: 5000,
      closing_cash: closing ?? expected
    }
  )
  const text = sent
    .toString('latin1')
    // eslint-disable-next-line no-control-regex -- these ARE control codes
    .replace(/\x1b@|[\x1b\x1d][a-zA-Z!][\s\S]/g, '')
  return { expected, lines: text.split('\n').map((l) => l.trimEnd()) }
}
const figure = (lines, label) =>
  lines
    .find((l) => l.startsWith(label))
    ?.slice(label.length)
    .trim()

for (const width of [32, 42, 56]) {
  console.log(`\nShift report on ${width}-column paper`)
  const { expected, lines } = await shiftReport(width)
  check('opening', figure(lines, 'Opening Cash:'), 'Rs.5000.00')
  check('cash sales', figure(lines, '+ Cash Sales:'), 'Rs.12000.00')
  check('cash in', figure(lines, '+ Cash In:'), 'Rs.2000.00')
  check('cash out', figure(lines, '- Cash Out:'), 'Rs.350.00')
  check('cash refunds only', figure(lines, '- Cash Refunds:'), 'Rs.700.00')
  check('which add up to the expected cash', figure(lines, '= Expected Cash:'), 'Rs.17950.00')
  check('the figure the app expects', expected, 17950)
  check('a balanced drawer says so', figure(lines, 'Difference:'), 'BALANCED')
  check('refunds to the card are separate', figure(lines, 'Refunds to Card:'), 'Rs.400.00')
  check(
    'reasons are printed',
    lines.filter((l) => /^ {2}\S/.test(l)),
    ['  Change from the bank', '  Tea and delivery']
  )
  if (new Date(2026, 11, 24).getTimezoneOffset() === -330) {
    check('started: local time', figure(lines, 'Started:'), '24/12/2026 08:30')
    check('ended', figure(lines, 'Ended:'), '24/12/2026 20:30')
    check('each movement with its time', figure(lines, '10:45 IN'), 'Rs.2000.00')
  }
  check(
    'nothing wider than the paper',
    lines.filter((l) => l.length > width),
    []
  )

  const short = await shiftReport(width, { closing: 2950 })
  check('SHORT survives a big amount', figure(short.lines, 'Difference:'), 'Rs.15000.00 SHORT')
  const over = await shiftReport(width, { closing: 17950.5 })
  check('OVER by cents', figure(over.lines, 'Difference:'), 'Rs.0.50 OVER')
  const quiet = await shiftReport(width, { movements: false })
  check('no movements, no section', quiet.lines.includes('CASH IN / OUT'), false)
}

finish()
