// Unit test for the Excel catalogue import.
//
// Run with:  npm run test:import
//
// Why this is not a Playwright spec: the risky part of the import is pure
// parsing and validation, and it lives in the main process. Driving it through
// the real IPC channel would mean stubbing `dialog.showOpenDialog` and shipping
// a binary .xlsx fixture — and the project has no xlsx *writer* dependency, only
// a reader. `importProductRows` takes already-parsed rows, which is exactly the
// seam to test: arrays in, decisions out.
//
// No test framework: esbuild (already present via Vite) bundles the module with
// the database and inventory layers stubbed, so this runs on plain Node with no
// native modules and no new dependencies.

import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'pharmapos-import-test-'))
const servicesDir = path.join(work, 'services')
fs.mkdirSync(servicesDir, { recursive: true })

// Stubs sit beside the bundle so its own `require('./database')` and
// `require('./inventory')` resolve to them.
fs.writeFileSync(
  path.join(servicesDir, 'database.js'),
  `exports.getDatabase = () => ({ transaction: (fn) => () => fn() })\n`
)
fs.writeFileSync(
  path.join(servicesDir, 'inventory.js'),
  `const calls = { products: [], batches: [], categories: [], suppliers: [] }
exports.__calls = calls
exports.__existing = []
exports.listProductCodes = () => exports.__existing
exports.getCategories = () => []
exports.getSuppliers = () => []
exports.createCategory = (d) => { calls.categories.push(d); return { id: 'cat-' + calls.categories.length } }
exports.createSupplier = (d) => { calls.suppliers.push(d); return { id: 'sup-' + calls.suppliers.length } }
exports.createProduct = (d) => { calls.products.push(d); return { id: 'p-' + calls.products.length } }
exports.createStockBatch = (d) => { calls.batches.push(d); return { id: 'b-' + calls.batches.length } }
`
)

// bin/esbuild is a JS shim on Windows but the native binary on macOS/Linux.
const ESBUILD = path.join(ROOT, 'node_modules/esbuild/bin/esbuild')
const esbuildIsJs = fs.readFileSync(ESBUILD).subarray(0, 2).toString() === '#!'

execFileSync(
  esbuildIsJs ? process.execPath : ESBUILD,
  [
    ...(esbuildIsJs ? [ESBUILD] : []),
    path.join(ROOT, 'src/main/services/inventory-import.ts'),
    '--bundle',
    '--platform=node',
    '--format=cjs',
    '--external:./database',
    '--external:./inventory',
    `--outfile=${path.join(servicesDir, 'inventory-import.js')}`
  ],
  { stdio: ['ignore', 'ignore', 'inherit'] }
)

const require_ = createRequire(path.join(servicesDir, 'x.js'))
const { importProductRows } = require_('./inventory-import.js')
const inv = require_('./inventory.js')

let pass = 0
const failures = []
const check = (name, cond, detail) => {
  if (cond) {
    pass++
    console.log('  ok   ' + name)
  } else {
    failures.push(name)
    console.log('  FAIL ' + name + (detail ? ' — ' + detail : ''))
  }
}
const reset = () => {
  const c = inv.__calls
  c.products.length = 0
  c.batches.length = 0
  c.categories.length = 0
  c.suppliers.length = 0
  inv.__existing.length = 0
}

const H = [
  'Name',
  'Cost Price',
  'Unit Price',
  'Current Stock',
  'Expiry Date',
  'Batch No',
  'Category',
  'Supplier',
  'Tax Rate'
]
const row = (o = {}) => [
  o.name ?? 'Paracetamol 500mg',
  o.cost ?? 10,
  o.price ?? 25,
  o.stock ?? 50,
  o.expiry ?? '2027-06-30',
  o.batch ?? 'B1',
  o.cat ?? 'Analgesics',
  o.sup ?? 'Acme',
  o.tax ?? 0
]

let r

console.log('\nH17 — number parsing')
reset()
r = importProductRows([H, row({ price: '1,234.50' })])
check(
  'comma thousands parsed, not truncated to 1 (parseFloat returned 1)',
  r.imported === 1 && inv.__calls.products[0].unit_price === 1234.5,
  JSON.stringify(r.errors)
)
reset()
r = importProductRows([H, row({ price: '1234,50' })])
check(
  'European decimal comma parsed',
  r.imported === 1 && inv.__calls.products[0].unit_price === 1234.5,
  JSON.stringify(r.errors)
)
reset()
r = importProductRows([H, row({ price: '12 tablets' })])
check(
  'non-numeric price refused rather than read as 12',
  r.imported === 0 && /not a number/.test(r.errors[0] ?? ''),
  JSON.stringify(r.errors)
)
reset()
r = importProductRows([H, row({ tax: 'abc' })])
// VAT is one shop-wide rate, so a Tax Rate column is recognised and ignored —
// whatever it holds, it neither blocks the row nor reaches the product.
check(
  'a Tax Rate column is ignored, readable or not',
  r.imported === 1 && r.errors.length === 0 && !('tax_rate' in inv.__calls.products[0]),
  JSON.stringify(r.errors)
)
reset()
r = importProductRows([
  ['Name', 'Cost Price', 'Unit Price', 'Current Stock', 'Expiry Date'],
  ['Aspirin', 5, 12, 3, '2027-01-31']
])
check(
  'an absent optional column takes the documented default',
  r.imported === 1 && inv.__calls.products[0].reorder_level === 10,
  JSON.stringify(r.errors)
)

console.log('\nH16 — expiry, batch, category, supplier are no longer dropped')
reset()
r = importProductRows([H, row()])
check(
  'expiry reaches the batch',
  inv.__calls.batches[0]?.expiry_date === '2027-06-30',
  JSON.stringify(inv.__calls.batches[0])
)
check(
  'batch number reaches the batch',
  inv.__calls.batches[0]?.batch_number === 'B1',
  JSON.stringify(inv.__calls.batches[0])
)
check(
  'category resolved and linked',
  inv.__calls.categories.length === 1 && inv.__calls.products[0].category_id === 'cat-1',
  JSON.stringify(inv.__calls.products[0])
)
check(
  'supplier resolved and linked',
  inv.__calls.suppliers.length === 1 && inv.__calls.products[0].supplier_id === 'sup-1',
  JSON.stringify(inv.__calls.products[0])
)
reset()
r = importProductRows([H, row({ expiry: '' })])
check(
  'stock with no expiry is refused — this was a whole catalogue silently untracked',
  r.imported === 0 && /no expiry date/i.test(r.errors[0] ?? ''),
  JSON.stringify(r.errors)
)
reset()
r = importProductRows([H.concat(['Track Expiry']), row({ expiry: '' }).concat(['no'])])
check(
  'Track Expiry = no allows stock without an expiry',
  r.imported === 1,
  JSON.stringify(r.errors)
)
reset()
r = importProductRows([H, row({ expiry: '', stock: 0 })])
check(
  'zero stock needs no expiry and creates no batch',
  r.imported === 1 && inv.__calls.batches.length === 0,
  JSON.stringify(r.errors)
)

console.log('\nExpiry formats')
for (const [input, expected] of [
  ['2027-06-30', '2027-06-30'],
  ['30/06/2027', '2027-06-30'],
  ['06-2027', '2027-06-30'],
  ['2027-06', '2027-06-30']
]) {
  reset()
  r = importProductRows([H, row({ expiry: input })])
  check(
    `${input} → ${expected}`,
    r.imported === 1 && inv.__calls.batches[0]?.expiry_date === expected,
    JSON.stringify(r.errors)
  )
}
reset()
r = importProductRows([H, row({ expiry: '06/07/2027' })])
check(
  'ambiguous DD/MM vs MM/DD is refused, not guessed',
  r.imported === 0 && /ambiguous/i.test(r.errors[0] ?? ''),
  JSON.stringify(r.errors)
)
reset()
r = importProductRows([H, row({ expiry: new Date(Date.UTC(2028, 2, 15)) })])
check(
  'a real Date cell is accepted',
  r.imported === 1 && inv.__calls.batches[0]?.expiry_date === '2028-03-15',
  JSON.stringify(r.errors)
)

console.log('\nAtomicity, duplicates, error capping')
reset()
r = importProductRows([
  H,
  row({ name: 'Good' }),
  row({ name: 'Bad', price: 'xx' }),
  row({ name: 'Also good' })
])
check(
  'one bad row writes nothing — a per-row transaction left 3,999 of 4,000 committed',
  r.imported === 0 && inv.__calls.products.length === 0,
  JSON.stringify({ imported: r.imported, written: inv.__calls.products.length })
)
reset()
r = importProductRows([
  H.concat(['Barcode']),
  row({ name: 'A' }).concat(['DUP']),
  row({ name: 'B' }).concat(['DUP'])
])
check(
  'a duplicate barcode within the sheet is caught before the database, naming both rows',
  r.imported === 0 && /already used on row 2/.test(r.errors[0] ?? ''),
  JSON.stringify(r.errors)
)
reset()
const many = [H]
for (let i = 0; i < 200; i++) many.push(row({ name: 'Item ' + i, price: 'bad' }))
r = importProductRows(many)
check(
  'errors capped at 50, with a count of the rest',
  r.errors.length === 50 && r.errorsTruncated === 150,
  JSON.stringify({ shown: r.errors.length, truncated: r.errorsTruncated })
)
check('total row count reported', r.totalRows === 200, String(r.totalRows))

console.log('\nHeader and shape validation')
r = importProductRows([
  ['Cost Price', 'Unit Price'],
  [1, 2]
])
check(
  'a missing Name column is reported once, not once per row',
  r.errors.length === 1 && /No "Name" column/.test(r.errors[0]),
  JSON.stringify(r.errors)
)
r = importProductRows([])
check(
  'an empty sheet is reported',
  r.errors.length === 1 && /empty/i.test(r.errors[0]),
  JSON.stringify(r.errors)
)
reset()
r = importProductRows([H, row({ name: 'Real' }), ['', '', '', '', '', '', '', '', '']])
check(
  'a trailing blank row is ignored rather than reported',
  r.imported === 1 && r.errors.length === 0,
  JSON.stringify(r.errors)
)

console.log('\nCost price — opening stock is never stored as costing nothing')
reset()
r = importProductRows([H, row({ cost: '' })])
check(
  'stock with a blank cost is a row error, not a silent 0 (it sold at "100% margin")',
  r.imported === 0 &&
    inv.__calls.batches.length === 0 &&
    /Row 2 .*no cost price/i.test(r.errors[0] ?? ''),
  JSON.stringify(r.errors)
)
reset()
r = importProductRows([H, row({ cost: 0 })])
check(
  'stock with a cost of 0 is a row error',
  r.imported === 0 && /cost price is 0/i.test(r.errors[0] ?? ''),
  JSON.stringify(r.errors)
)
reset()
r = importProductRows([H, row({ cost: -3 })])
check(
  'a negative cost is a row error',
  r.imported === 0 && /cannot be negative/i.test(r.errors[0] ?? ''),
  JSON.stringify(r.errors)
)
reset()
r = importProductRows([
  ['Name', 'Unit Price', 'Current Stock', 'Expiry Date'],
  ['Aspirin', 12, 3, '2027-01-31'],
  ['Ibuprofen', 15, 4, '2027-01-31'],
  ['Catalogue only', 20, 0, '']
])
check(
  'a sheet with no cost column and stock is refused, reported once',
  r.imported === 0 &&
    r.errors.length === 1 &&
    /No "Cost Price" column.*2 rows have stock/.test(r.errors[0] ?? ''),
  JSON.stringify(r.errors)
)
reset()
r = importProductRows([H, row({ cost: '', stock: 0, expiry: '' })])
check(
  'a blank cost with no stock is allowed — no batch, the first receipt sets the cost',
  r.imported === 1 && inv.__calls.batches.length === 0,
  JSON.stringify(r.errors)
)
reset()
r = importProductRows([H, row({ cost: 7.5 })])
check(
  'the batch carries the sheet cost',
  r.imported === 1 && inv.__calls.batches[0]?.cost_price === 7.5,
  JSON.stringify(inv.__calls.batches[0])
)

console.log('\nRows matching an existing product are skipped, not fatal')
const HB = H.concat(['Barcode', 'SKU'])
const rowB = (o = {}) => row(o).concat([o.barcode ?? '', o.sku ?? ''])
reset()
inv.__existing.push(
  { id: 'e1', name: 'Paracetamol 500mg', barcode: '4790001', sku: 'PARA500', is_active: 1 },
  { id: 'e2', name: 'Old Syrup', barcode: null, sku: 'SYR01', is_active: 0 }
)
r = importProductRows([
  HB,
  rowB({ name: 'Paracetamol 500mg', barcode: '4790001', stock: 99 }),
  rowB({ name: 'New Item', barcode: '4790999', sku: 'NEW01' }),
  rowB({ name: 'Syrup renamed', sku: 'SYR01' }),
  // Garbage figures on a skipped row do not block the file: they are never used.
  rowB({ name: 'Paracetamol again', barcode: '4790001', price: 'xx', cost: '' })
])
check(
  'the rest of the file imports — a duplicate used to roll back everything (UNIQUE error)',
  r.imported === 1 &&
    r.errors.length === 0 &&
    inv.__calls.products.length === 1 &&
    inv.__calls.products[0].name === 'New Item',
  JSON.stringify(r)
)
check(
  'a skipped row adds no batch',
  inv.__calls.batches.length === 1 && inv.__calls.batches[0].product_id === 'p-1',
  JSON.stringify(inv.__calls.batches)
)
check(
  'matched by barcode first, listed with row, name and code',
  r.skippedCount === 3 &&
    r.skipped[0].row === 2 &&
    r.skipped[0].matchedBy === 'barcode' &&
    r.skipped[0].code === '4790001' &&
    r.skipped[0].name === 'Paracetamol 500mg',
  JSON.stringify(r.skipped)
)
check(
  'matched by SKU when there is no barcode, discontinued products included',
  r.skipped[1].row === 4 &&
    r.skipped[1].matchedBy === 'sku' &&
    r.skipped[1].existingName === 'Old Syrup' &&
    r.skipped[1].existingDiscontinued === true,
  JSON.stringify(r.skipped)
)
reset()
inv.__existing.push({ id: 'e1', name: 'A', barcode: 'X1', sku: null, is_active: 1 })
r = importProductRows([HB, rowB({ name: 'A', barcode: 'X1' })])
check(
  'a file where every row exists reports the skips and no error',
  r.imported === 0 && r.errors.length === 0 && r.skippedCount === 1,
  JSON.stringify(r)
)
reset()
r = importProductRows([HB, rowB({ name: 'A', sku: 'S1' }), rowB({ name: 'B', sku: 'S1' })])
check(
  'a duplicate SKU within the sheet is caught before the database, naming both rows',
  r.imported === 0 && /SKU S1 already used on row 2/.test(r.errors[0] ?? ''),
  JSON.stringify(r.errors)
)

console.log('\nR1 — per-batch selling price')
reset()
r = importProductRows([H, row({ price: 25 })])
check(
  'a batch at the product price is left blank, so it follows later price changes',
  r.imported === 1 && inv.__calls.batches[0]?.selling_price === undefined,
  JSON.stringify(inv.__calls.batches[0])
)

console.log('\nRows with no barcode or SKU match on name, generic name and unit')
const HG = H.concat(['Generic Name', 'Unit', 'Barcode'])
const rowG = (o = {}) => row(o).concat([o.generic ?? '', o.unit ?? '', o.barcode ?? ''])
const existing = (o = {}) => ({
  id: 'e1',
  name: 'Panadol  Tablets',
  generic_name: 'Paracetamol',
  unit: 'pcs',
  barcode: null,
  sku: null,
  is_active: 1,
  ...o
})
reset()
inv.__existing.push(existing())
r = importProductRows([HG, rowG({ name: ' panadol tablets ', generic: 'PARACETAMOL' })])
check(
  're-importing does not duplicate the product or its stock',
  r.imported === 0 &&
    r.errors.length === 0 &&
    inv.__calls.products.length === 0 &&
    inv.__calls.batches.length === 0 &&
    r.skippedCount === 1 &&
    r.skipped[0].matchedBy === 'name' &&
    r.skipped[0].existingName === 'Panadol  Tablets',
  JSON.stringify(r)
)
reset()
inv.__existing.push(existing({ unit: 'piece', is_active: 0 }))
r = importProductRows([HG, rowG({ name: 'Panadol Tablets', generic: 'Paracetamol' })])
check(
  'a form-made "piece" matches a sheet with no unit; discontinued is flagged',
  r.imported === 0 && r.skipped[0]?.existingDiscontinued === true,
  JSON.stringify(r)
)
for (const [label, over] of [
  ['unit', { unit: 'box' }],
  ['generic name', { generic: 'Ibuprofen' }],
  ['barcode (rows with codes keep the code rules)', { barcode: '999' }]
]) {
  reset()
  inv.__existing.push(existing())
  r = importProductRows([HG, rowG({ name: 'Panadol Tablets', generic: 'Paracetamol', ...over })])
  check(`a different ${label} imports`, r.imported === 1, JSON.stringify(r))
}

console.log('\nBad values are row errors, not an aborted import')
const HR = H.concat(['Reorder Level', 'Reorder Qty'])
const rowR = (o = {}) => row(o).concat([o.level ?? '', o.qty ?? ''])
for (const [label, over, pattern] of [
  ['negative price', { price: -5 }, /selling price cannot be negative/i],
  ['out-of-range expiry year', { expiry: '2099-01-01' }, /too far in the future/i],
  ['negative reorder level', { level: -1 }, /reorder level cannot be negative/i],
  ['decimal reorder level', { level: 2.5 }, /reorder level must be a whole number/i],
  ['decimal reorder quantity', { qty: 1.5 }, /reorder quantity must be a whole number/i],
  ['implausible stock', { stock: 5_000_000 }, /quantity is implausibly large|stock/i],
  ['over-long name', { name: 'x'.repeat(201) }, /too long/i]
]) {
  reset()
  r = importProductRows([HR, rowR(), rowR({ name: 'Bad', ...over })])
  check(
    `${label} is reported with its row number`,
    r.imported === 0 &&
      inv.__calls.products.length === 0 &&
      /^Row 3 /.test(r.errors[0] ?? '') &&
      pattern.test(r.errors[0] ?? ''),
    JSON.stringify(r.errors)
  )
}

fs.rmSync(work, { recursive: true, force: true })

console.log(`\n${pass}/${pass + failures.length} passed`)
if (failures.length) {
  console.log('failed:\n  ' + failures.join('\n  '))
  process.exit(1)
}
