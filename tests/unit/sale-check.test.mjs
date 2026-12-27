/* eslint-disable @typescript-eslint/explicit-function-return-type -- plain .mjs, no annotations */
// Unit test for the check every sale passes before it is written.
//
// createSale stored whatever the renderer sent: an empty cart, half a tablet, a
// total that did not follow from the lines, a price from a basket held since
// before the price changed. checkSale recomputes all of it from the catalogue.
// The cart's own arithmetic (calculations.ts) builds the requests here, so this
// also proves that what the till sends is never refused.

import { createRequire } from 'node:module'
import { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'pharmapos-sale-check-test-'))

createRequire(path.join(ROOT, 'package.json'))('esbuild').buildSync({
  entryPoints: {
    check: path.join(ROOT, 'src/main/services/sale-check.ts'),
    cart: path.join(ROOT, 'src/renderer/src/lib/calculations.ts'),
    totals: path.join(ROOT, 'src/shared/sale-totals.ts')
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outdir: work,
  logLevel: 'error'
})
const require_ = createRequire(path.join(work, 'x.js'))
const { checkSale } = require_('./check.js')
const cart = require_('./cart.js')
const { isTenderTooHigh } = require_('./totals.js')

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
/** Refused, with a message matching `pattern` that never shows an id. */
const refused = (name, sale, pattern) => {
  let message = '(accepted)'
  try {
    checkSale(db, sale)
  } catch (e) {
    message = e.message
  }
  check(name, pattern.test(message) && !/id-/.test(message) ? 'refused' : message, 'refused')
}

const db = new DatabaseSync(':memory:')
db.exec(`
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
  INSERT INTO settings VALUES ('vat_rate', '18'), ('currency_symbol', 'Rs.');
  CREATE TABLE products (id TEXT PRIMARY KEY, name TEXT, unit_price REAL, is_active INTEGER);
  CREATE TABLE stock_batches (id TEXT PRIMARY KEY, product_id TEXT, quantity REAL,
                              selling_price REAL, expiry_date TEXT, received_date TEXT);
  INSERT INTO products VALUES ('id-para', 'Paracetamol', 100, 1), ('id-amox', 'Amoxil', 33.35, 1),
                              ('id-old', 'Withdrawn Syrup', 50, 0), ('id-out', 'Sold Out Gel', 20, 1);
  INSERT INTO stock_batches VALUES
    ('b1', 'id-para', 4, NULL, '2098-01-01', '2026-01-01'),
    ('b2', 'id-para', 20, 150, '2099-01-01', '2026-01-01'),
    ('b3', 'id-amox', 50, NULL, '2099-01-01', '2026-01-01'),
    ('b4', 'id-old', 50, NULL, '2099-01-01', '2026-01-01'),
    ('b5', 'id-out', 5, 25, '2020-01-01', '2019-01-01');
`)
const NAMES = {
  'id-para': 'Paracetamol',
  'id-amox': 'Amoxil',
  'id-old': 'Withdrawn Syrup',
  'id-out': 'Sold Out Gel'
}

/** The request the payment dialog sends for these [product, quantity, price] lines. */
function request(lines, { discount = null, method = 'cash', cash, vat = 18, ...over } = {}) {
  const items = lines.map(([product_id, quantity, unit_price]) => ({
    product_id,
    product_name: NAMES[product_id] ?? 'Mystery Item',
    quantity,
    unit_price,
    line_total: cart.calculateLineTotal(unit_price, quantity)
  }))
  const subtotal = cart.calculateSubtotal(items)
  const discount_amount = cart.calculateSaleDiscountAmount(subtotal, discount)
  const total = cart.calculateTotal(subtotal, discount_amount)
  const received = method === 'cash' ? (cash ?? total) : 0
  return {
    items,
    subtotal,
    discount_amount,
    discount_type: discount?.type ?? null,
    discount_value: discount?.value ?? 0,
    tax_amount: cart.calculateItemsTax(items, vat, discount_amount),
    total,
    payment_method: method,
    cash_received: received,
    card_received: method === 'card' ? total : 0,
    change_given: method === 'cash' ? cart.calculateChange(received, total) : 0,
    ...over
  }
}

console.log('\nWhat the till sends is accepted, and recomputed to the same figures')
{
  const s = checkSale(db, request([['id-para', 2, 100]], { cash: 500 }))
  check(
    'a plain cash sale',
    [s.subtotal, s.tax_amount, s.total, s.change_given],
    [200, 30.51, 200, 300]
  )
  // 4 left at the product's own price, then a batch marked 150: the customer was
  // quoted 100 and pays 100 for all ten.
  const span = checkSale(db, request([['id-para', 10, 100]]))
  check(
    'a line across two batches keeps the quoted price',
    [span.lines[0].unit_price, span.total],
    [100, 1000]
  )
  check(
    'card',
    checkSale(db, request([['id-para', 1, 100]], { method: 'card' })).card_received,
    100
  )
  check(
    'a free sale (100% off)',
    checkSale(db, request([['id-para', 1, 100]], { discount: { type: 'percentage', value: 100 } }))
      .total,
    0
  )

  // Awkward prices, quantities and discounts: rounding must never refuse one.
  let accepted = 0
  let tried = 0
  const problems = []
  for (let a = 1; a <= 12; a++) {
    for (let b = 1; b <= 12; b++) {
      for (const discount of [
        null,
        { type: 'percentage', value: 7.5 },
        { type: 'percentage', value: 33.33 },
        { type: 'fixed', value: 0.07 * a * b },
        { type: 'fixed', value: 999999 }
      ]) {
        tried++
        try {
          const s = checkSale(
            db,
            request(
              [
                ['id-para', a, 100],
                ['id-amox', b, 33.35]
              ],
              { discount }
            )
          )
          const lineVat = Math.round(s.lines.reduce((t, l) => t + l.tax_amount, 0) * 100) / 100
          if (lineVat === s.tax_amount) accepted++
          else problems.push([a, b, discount, 'line VAT', lineVat, s.tax_amount])
        } catch (e) {
          problems.push([a, b, discount, e.message])
        }
      }
    }
  }
  check(`${tried} mixed baskets, none refused`, [accepted, problems.slice(0, 3)], [tried, []])
}

console.log('\nLines that cannot be sold')
refused('an empty cart', request([]), /nothing in this sale/i)
refused('no items at all', { ...request([['id-para', 1, 100]]), items: undefined }, /nothing in/i)
for (const q of [0, -1, 0.5, NaN, '2']) {
  refused(`quantity ${q}`, request([['id-para', q, 100]]), /quantity of Paracetamol.*whole number/)
}
refused('discontinued', request([['id-old', 1, 50]]), /Withdrawn Syrup has been discontinued/)
refused('not in the catalogue', request([['id-none', 1, 5]]), /Mystery Item is no longer in/)
refused(
  'more than there is',
  request([['id-para', 25, 100]]),
  /Insufficient sellable stock of Paracetamol: 25 needed, 24 available/
)
refused(
  'more than there is, across two lines',
  request([
    ['id-para', 20, 100],
    ['id-para', 5, 100]
  ]),
  /25 needed, 24 available/
)
refused(
  'only expired stock: says stock, not "the price changed"',
  request([['id-out', 1, 25]]),
  /stock of Sold Out Gel: 1 needed, 0 available/
)

console.log('\nThe price must be the one the till would quote now')
refused(
  'names the product, both prices and the way out',
  request([['id-para', 1, 150]]),
  /price of Paracetamol is now Rs\. 100\.00, but this sale has it at Rs\. 150\.00.*Remove it.*add it again/
)
refused('no price', request([['id-para', 1, NaN]]), /price of Paracetamol is now/)

console.log('\nFigures that do not add up')
{
  const good = request([['id-para', 2, 100]], { discount: { type: 'fixed', value: 10 } })
  refused(
    'line total',
    { ...good, items: [{ ...good.items[0], line_total: 20 }] },
    /2 × Paracetamol comes to Rs\. 200\.00, not Rs\. 20\.00/
  )
  refused('subtotal', { ...good, subtotal: 150 }, /subtotal should be Rs\. 200\.00/)
  refused('discount', { ...good, discount_amount: 100 }, /discount should be Rs\. 10\.00/)
  refused(
    'discount with no type',
    { ...good, discount_type: null },
    /discount should be Rs\. 0\.00/
  )
  refused('VAT', { ...good, tax_amount: 0 }, /VAT should be Rs\. 28\.98/)
  refused('total', { ...good, total: 1 }, /total should be Rs\. 190\.00/)
  refused('change', { ...good, change_given: 50 }, /change should be Rs\. 0\.00/)
  refused('a missing total', { ...good, total: undefined }, /total should be/)
  check(
    'a cent of rounding is not a mismatch',
    checkSale(db, { ...good, total: 190.01 }).total,
    190
  )
}

console.log('\nThe tender')
refused('short cash', request([['id-para', 1, 100]], { cash: 99 }), /Insufficient cash.*Rs\. 1\.00/)
refused('no cash', request([['id-para', 1, 100]], { cash: NaN }), /Insufficient cash/)
refused(
  'a barcode in the cash field',
  request([['id-para', 1, 100]], { cash: 89_000_000_000_000 }),
  /far more than the total/
)
refused(
  'a short card amount',
  { ...request([['id-para', 1, 100]], { method: 'card' }), card_received: 10 },
  /card amount should be Rs\. 100\.00/
)
refused(
  'an unknown method',
  { ...request([['id-para', 1, 100]]), payment_method: 'cheque' },
  /cash or card/
)
{
  const mixed = {
    ...request([['id-para', 1, 100]]),
    payment_method: 'mixed',
    cash_received: 60,
    card_received: 40
  }
  check('mixed adds up', checkSale(db, mixed).card_received, 40)
  refused('mixed does not', { ...mixed, card_received: 30 }, /together should be Rs\. 100\.00/)
}

console.log('\nReal notes are never "too much"')
for (const [cash, total] of [
  [5000, 20],
  [10000, 20],
  [5000, 0.5],
  [15000, 5001],
  [100000, 50000]
]) {
  check(`${cash} for ${total}`, isTenderTooHigh(cash, total), false)
}
for (const [cash, total] of [
  [50000, 3000],
  [4790001, 85],
  [4790001234567, 25000]
]) {
  check(`${cash} for ${total} is refused`, isTenderTooHigh(cash, total), true)
}

console.log(`\n${pass} passed, ${failures.length} failed`)
fs.rmSync(work, { recursive: true, force: true })
if (failures.length) {
  console.log('Failed:\n  ' + failures.join('\n  '))
  process.exit(1)
}
