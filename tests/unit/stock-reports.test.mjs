/* eslint-disable @typescript-eslint/explicit-function-return-type -- plain .mjs, no annotations */
// Unit test for the figures kept per batch of stock: what a batch has earned
// (Batch History), what the stock is worth, and the low-stock alerts.
//
// Batch History counted the VAT as revenue and never took a refund off: 10 sold at
// 118 including 18% VAT, bought at 80, showed a margin of 380 instead of 200, and
// still 380 after 9 of them came back.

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

const { dbIndex, sales, reports, queries } = await loadSources({
  dbIndex: 'src/main/db/index.ts',
  sales: 'src/main/services/sales.ts',
  reports: 'src/main/services/analytics/reports.ts',
  queries: 'src/main/services/analytics/queries.ts'
})
const { check, finish } = checker()

function insertBatch(
  db,
  id,
  product,
  { quantity = 0, cost = 80, price = 118, expiry = null } = {}
) {
  db.prepare(
    `INSERT INTO stock_batches (id, product_id, batch_number, quantity, cost_price, selling_price,
                                expiry_date, received_date, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, '2026-01-01', 'x')`
  ).run(id, product, id, quantity, cost, price, expiry)
}
const at = new Date(2026, 11, 1, 12)
const totals = (batch) => sales.getBatchLedger(batch).totals

console.log('\nBatch History: net of VAT, and of refunds')
{
  const db = openAppDb(dbIndex.initDb)
  insertProduct(db, 'p1')
  insertBatch(db, 'b1', 'p1')
  insertSale(db, {
    id: 's1',
    at,
    lines: [{ product: 'p1', quantity: 10, total: 1180, tax: 180, batches: [['b1', 10]] }]
  })
  check('10 sold at 118 incl. VAT, cost 80', totals('b1'), {
    quantitySold: 10,
    revenue: 1000,
    cost: 800,
    margin: 200
  })
  insertRefund(db, { id: 'r1', sale: 's1', at, items: [['p1', 9]], total: 1062, tax: 162 })
  check('9 of them back: one unit left sold', totals('b1'), {
    quantitySold: 1,
    revenue: 100,
    cost: 80,
    margin: 20
  })
  const [row] = sales.getBatchLedger('b1').sold
  check('the list says how many came back', [row.quantity, row.refunded_quantity], [10, 9])
  insertRefund(db, {
    id: 'r2',
    sale: 's1',
    at,
    items: [['p1', 1]],
    total: 118,
    tax: 18,
    restock: 0,
    full: true
  })
  check('the last one back but thrown away: its cost is lost', totals('b1'), {
    quantitySold: 0,
    revenue: 0,
    cost: 80,
    margin: -80
  })
}

console.log('\nA line from two batches: refunds come off them in the order dispensed')
{
  const db = openAppDb(dbIndex.initDb)
  insertProduct(db, 'p1')
  insertBatch(db, 'a', 'p1')
  insertBatch(db, 'b', 'p1')
  insertSale(db, {
    id: 's1',
    at,
    lines: [
      {
        product: 'p1',
        quantity: 10,
        total: 1311.12,
        discount: 131.12,
        tax: 180,
        batches: [
          ['a', 4, 70],
          ['b', 6, 90]
        ]
      }
    ]
  })
  insertSale(db, {
    id: 'void',
    at,
    status: 'voided',
    lines: [{ product: 'p1', quantity: 2, total: 236, tax: 36, batches: [['a', 2]] }]
  })
  const sold = (batch) => [totals(batch).quantitySold, totals(batch).revenue, totals(batch).cost]
  check('A: 4 at 100 net after the discount', sold('a'), [4, 400, 280])
  check('B: 6', sold('b'), [6, 600, 540])
  check('the void is listed but not counted', sales.getBatchLedger('a').sold.length, 2)
  insertRefund(db, { id: 'r1', sale: 's1', at, items: [['p1', 3]], total: 354 })
  check(
    '3 back: all from A',
    [sold('a'), sold('b')],
    [
      [1, 100, 70],
      [6, 600, 540]
    ]
  )
  insertRefund(db, { id: 'r2', sale: 's1', at, items: [['p1', 3]], total: 354 })
  check(
    '3 more: the last of A, then 2 from B',
    [sold('a'), sold('b')],
    [
      [0, 0, 0],
      [4, 400, 360]
    ]
  )
}

console.log('\nValuation: discontinued stock is still stock')
{
  const db = openAppDb(dbIndex.initDb)
  insertProduct(db, 'p1', { name: 'Amoxil' })
  insertProduct(db, 'p2', { name: 'Old Syrup', active: 0, category: 'c2' })
  insertBatch(db, 'b1', 'p1', { quantity: 10, cost: 80, price: 100 })
  insertBatch(db, 'b2', 'p2', { quantity: 5, cost: 40, price: 60, expiry: '2099-01-01' })
  insertBatch(db, 'b3', 'p2', { quantity: 3, cost: 40, price: 60, expiry: '2020-01-01' })
  insertBatch(db, 'b4', 'p2', { quantity: 0, cost: 40, price: 60 })
  const v = reports.generateInventoryValuation()
  check('value and cost', [v.total_value, v.total_cost, v.total_items], [1300, 1000, 2])
  check('expired', [v.expired_units, v.expired_cost, v.expired_value], [3, 120, 180])
  check(
    'marked',
    v.by_product.map((p) => [p.product_name, p.quantity, p.discontinued]),
    [
      ['Amoxil', 10, false],
      ['Old Syrup', 5, true]
    ]
  )
  check(
    'its category too',
    v.by_category.map((c) => [c.category_name, c.total_value]),
    [
      ['Antibiotics', 1000],
      ['Pain', 300]
    ]
  )
  check('its expired batch is the one the alerts raise', queries.getExpiryAlerts().length, 1)
}

console.log('\nLow stock: all of it')
{
  const db = openAppDb(dbIndex.initDb)
  for (let i = 0; i < 250; i++) {
    insertProduct(db, `p${i}`)
    insertBatch(db, `b${i}`, `p${i}`, { quantity: i % 5 })
  }
  const alerts = queries.getLowStockAlerts()
  check('250 products low, 250 alerts', alerts.length, 250)
  check('lowest first', [alerts[0].current_stock, alerts[249].current_stock], [0, 4])
}

finish()
