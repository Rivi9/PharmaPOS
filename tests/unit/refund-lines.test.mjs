/* eslint-disable @typescript-eslint/explicit-function-return-type -- plain .mjs, no annotations */
// Unit test for which sale line a refund's units came from.
//
// One product can be on two lines of a sale at different prices and costs. The
// refund itself, the reports and Batch History each have to pick the same line, or
// they disagree about the money, so they share one rule (assignRefund in
// src/main/services/analytics/ledger.ts). Refunds from before the sale line was
// recorded name only the product.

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

const { dbIndex, ledger, batches, history } = await loadSources({
  dbIndex: 'src/main/db/index.ts',
  ledger: 'src/main/services/analytics/ledger.ts',
  batches: 'src/main/services/analytics/batch-ledger.ts',
  history: 'src/main/services/sales-history.ts'
})
const { check, finish } = checker()
const at = (day) => new Date(2026, 11, day, 12)
const sum = (rows, key) => Math.round(rows.reduce((s, r) => s + r[key], 0) * 100) / 100

/** The same tablet twice: 2 at Rs. 118 (cost 80, batch a), 3 at Rs. 59 (cost 30, batch b). */
function twoLines() {
  const db = openAppDb(dbIndex.initDb)
  insertProduct(db, 'p1')
  for (const [id, cost] of [
    ['a', 80],
    ['b', 30]
  ]) {
    db.prepare(
      `INSERT INTO stock_batches (id, product_id, batch_number, quantity, cost_price, received_date, created_at)
       VALUES (?, 'p1', ?, 10, ?, 'x', 'x')`
    ).run(id, id, cost)
  }
  insertSale(db, {
    id: 's1',
    at: at(1),
    lines: [
      { product: 'p1', quantity: 2, total: 236, tax: 36, cost: 80, batches: [['a', 2]] },
      { product: 'p1', quantity: 3, total: 177, tax: 27, cost: 30, batches: [['b', 3]] }
    ]
  })
  return db
}
const refundsOf = (db) => ledger.saleLedger(db).entries.filter((e) => e.kind === 'refund')
const soldFrom = (db, batch) => batches.batchSales(db, batch).totals.quantitySold

console.log('A refund that names the second line')
{
  const db = twoLines()
  insertRefund(db, {
    id: 'r1',
    sale: 's1',
    at: at(2),
    items: [['p1', 3, 's1-1']],
    total: 177,
    tax: 27
  })
  const back = refundsOf(db)
  check('the reports take back the second line: its price', sum(back, 'gross'), -177)
  check('  its VAT', sum(back, 'tax'), -27)
  check('  and its cost, not the first line’s', sum(back, 'cost'), -90)
  check('Batch History returns the units to the second line’s batch', soldFrom(db, 'b'), 0)
  check('  and leaves the first line’s batch as sold', soldFrom(db, 'a'), 2)
  const next = history.quoteRefund(db, 's1', [
    { sale_item_id: 's1-0', product_id: 'p1', quantity: 2 }
  ])
  check('the first line can still be refunded in full', next.amount, 236)
}

console.log('An older refund that names only the product')
{
  const db = twoLines()
  insertRefund(db, { id: 'r1', sale: 's1', at: at(2), items: [['p1', 4]], total: 354, tax: 54 })
  check('fills the first line, then the second', [soldFrom(db, 'a'), soldFrom(db, 'b')], [0, 1])
  check('and costs what those units cost', sum(refundsOf(db), 'cost'), -(2 * 80 + 2 * 30))
  const next = history.quoteRefund(db, 's1', [{ product_id: 'p1', quantity: 1 }])
  check('so the one unit left is the second line’s', next.amount, 59)
  let refused = ''
  try {
    history.quoteRefund(db, 's1', [{ product_id: 'p1', quantity: 2 }])
  } catch (err) {
    refused = err.message
  }
  check('and no more than that can be refunded', /only 1 remain/.test(refused), true)
}

console.log('One unit at a time')
{
  const db = openAppDb(dbIndex.initDb)
  insertProduct(db, 'p1')
  insertSale(db, {
    id: 's1',
    at: at(1),
    lines: [{ product: 'p1', quantity: 30, total: 99.9, tax: 15.24, cost: 2 }]
  })
  const quoted = []
  for (let i = 0; i < 30; i++) {
    const q = history.quoteRefund(db, 's1', [
      { sale_item_id: 's1-0', product_id: 'p1', quantity: 1 }
    ])
    quoted.push(q)
    insertRefund(db, {
      id: `r${i}`,
      sale: 's1',
      at: at(2 + Math.floor(i / 5)),
      items: [['p1', 1, 's1-0']],
      total: q.amount,
      tax: q.tax
    })
  }
  check('30 refunds hand back exactly what was paid', sum(quoted, 'amount'), 99.9)
  check('and exactly the VAT on the sale (it was 15.30 of 15.24)', sum(quoted, 'tax'), 15.24)
  check(
    'the reports agree',
    [sum(refundsOf(db), 'gross'), sum(refundsOf(db), 'tax')],
    [-99.9, -15.24]
  )
  check('and the last one closes the sale', quoted.map((q) => q.fully_refunded).indexOf(true), 29)
}

finish()
