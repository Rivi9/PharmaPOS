/* eslint-disable @typescript-eslint/explicit-function-return-type -- plain .mjs, no annotations */
// Unit test for the day a refund is booked on, across every report.
//
// The rule (src/main/services/analytics/ledger.ts): a refund is booked on the
// local day it is PAID, and the sale stays counted on its own day. A Rs. 1180 sale
// in November refunded in December used to rewrite November, whose VAT had already
// been filed, and appeared as a refund in neither month.
//
// Also: the one-off rebuild of rollup rows written under the old rule, refunds that
// add up to the sale to the cent, and the day ranges the queries use.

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

const { dbIndex, ledger, queries, aggregation, reports, upgrade } = await loadSources({
  dbIndex: 'src/main/db/index.ts',
  ledger: 'src/main/services/analytics/ledger.ts',
  queries: 'src/main/services/analytics/queries.ts',
  aggregation: 'src/main/services/analytics/aggregation.ts',
  reports: 'src/main/services/analytics/reports.ts',
  upgrade: 'src/main/services/analytics/rollup-upgrade.ts'
})
const { check, finish } = checker()
const { getDailyMetrics, getPeriodMetrics, getTopProducts, getCategoryBreakdown } = queries
const { generateSalesReport, generateProfitLossReport } = reports
const { rebuildProductSalesDaily, refundLineAmounts, saleLedger } = ledger

const NOV = ['2026-11-01', '2026-11-30']
const DEC = ['2026-12-01', '2026-12-31']
const local = (month, day, hour = 12, minute = 0) => new Date(2026, month - 1, day, hour, minute)
const cents = (n) => Math.round(n * 100) / 100

/** The brief's example: Rs. 1180 with VAT 180, cost 800, sold 20 Nov, refunded 5 Dec. */
function novemberSale({ restock = 1, refunded = true } = {}) {
  const db = openAppDb(dbIndex.initDb)
  insertProduct(db, 'p1', { name: 'Amoxil' })
  insertSale(db, {
    id: 's1',
    at: local(11, 20),
    lines: [{ product: 'p1', quantity: 10, total: 1180, tax: 180, cost: 80 }]
  })
  if (refunded) {
    insertRefund(db, {
      id: 'r1',
      sale: 's1',
      at: local(12, 5),
      items: [['p1', 10]],
      total: 1180,
      tax: 180,
      restock,
      full: true
    })
  }
  rebuildProductSalesDaily(db)
  return db
}
const salesFigures = (r) => ({
  gross: r.total_gross_sales,
  vat: r.total_vat,
  refunded: r.total_refunded,
  net: r.total_sales,
  cost: r.total_cost,
  profit: r.total_profit,
  transactions: r.total_transactions,
  items: r.total_items_sold,
  avg: r.avg_transaction
})
const plFigures = (r) => [r.total_revenue, r.total_cost, r.gross_profit]

console.log(`\n(timezone offset ${-new Date(2026, 9, 20).getTimezoneOffset()} min)`)

console.log('\nA November sale refunded in December leaves November alone')
{
  novemberSale({ refunded: false })
  const before = {
    sales: generateSalesReport(...NOV),
    pl: generateProfitLossReport(...NOV),
    trend: getPeriodMetrics(...NOV),
    top: getTopProducts(...NOV),
    categories: getCategoryBreakdown(...NOV)
  }
  novemberSale()
  check('the sales report for November is unchanged', generateSalesReport(...NOV), before.sales)
  check('the P&L for November is unchanged', generateProfitLossReport(...NOV), before.pl)
  check('the November trend is unchanged', getPeriodMetrics(...NOV), before.trend)
  check('the November top products are unchanged', getTopProducts(...NOV), before.top)
  check('the November categories are unchanged', getCategoryBreakdown(...NOV), before.categories)
  check('November: gross 1180, VAT 180, 1 transaction', salesFigures(generateSalesReport(...NOV)), {
    gross: 1180,
    vat: 180,
    refunded: 0,
    net: 1000,
    cost: 800,
    profit: 200,
    transactions: 1,
    items: 10,
    avg: 1000
  })
}

console.log('\nDecember, which holds only the refund, shows it as negative')
{
  novemberSale()
  const dec = generateSalesReport(...DEC)
  check('sales report', salesFigures(dec), {
    gross: -1180,
    vat: -180,
    refunded: 1180,
    net: -1000,
    cost: -800,
    profit: -200,
    transactions: 0,
    items: -10,
    avg: 0
  })
  check('its one day', dec.daily_breakdown, [
    { date: '2026-12-05', sales: -1000, refunds: 1180, profit: -200, transactions: 0 }
  ])
  check('paid back the way the sale was paid', dec.payment_methods, [
    { method: 'cash', count: 0, amount: -1180 }
  ])
  check('top products', dec.top_products, [
    { product_name: 'Amoxil', quantity: -10, revenue: -1000, profit: -200 }
  ])
  const pl = generateProfitLossReport(...DEC)
  check('P&L', plFigures(pl), [-1000, -800, -200])
  check('no margin on negative revenue', pl.gross_margin_percent, 0)
  check('P&L by month', pl.by_month, [
    { month: '2026-12', revenue: -1000, cost: -800, profit: -200 }
  ])
  check('dashboard day', getDailyMetrics('2026-12-05'), {
    date: '2026-12-05',
    total_sales: -1000,
    total_profit: -200,
    total_cost: -800,
    transaction_count: 0,
    items_sold: -10,
    avg_transaction: 0
  })
  check(
    'category: negative, and a share of nothing',
    getCategoryBreakdown(...DEC).map((c) => [c.category_name, c.total_revenue, c.percentage]),
    [['Antibiotics', -1000, 0]]
  )
  check('top products list', getTopProducts(...DEC)[0].total_revenue, -1000)

  const both = generateSalesReport(NOV[0], DEC[1])
  check(
    'over both months it nets to nothing',
    [both.total_gross_sales, both.total_vat, both.total_sales, both.total_profit],
    [0, 0, 0, 0]
  )
  check('and is still one transaction', both.total_transactions, 1)
}

console.log('\nThe cost comes back only with the goods')
{
  novemberSale({ restock: 0 })
  const dec = generateSalesReport(...DEC)
  check('not restocked: no cost back', dec.total_cost, 0)
  check('so the whole net refund is lost', dec.total_profit, -1000)
  check('the P&L says the same', plFigures(generateProfitLossReport(...DEC)), [-1000, 0, -1000])
}

console.log('\nA refund among other sales')
{
  const db = novemberSale()
  insertProduct(db, 'p2', { name: 'Panadol', category: 'c2' })
  // 00:30 on 5 December in Colombo is 19:00 UTC on the 4th.
  insertSale(db, {
    id: 's2',
    at: local(12, 5, 0, 30),
    method: 'card',
    lines: [{ product: 'p2', quantity: 2, total: 236, tax: 36, cost: 50 }]
  })
  insertSale(db, {
    id: 'void',
    at: local(12, 5, 9),
    status: 'voided',
    lines: [{ product: 'p2', quantity: 5, total: 590, tax: 90, cost: 50 }]
  })
  rebuildProductSalesDaily(db)
  const day = getDailyMetrics('2026-12-05')
  check('net of the day', day.total_sales, -800)
  check('one transaction: not the refund, not the void', day.transaction_count, 1)
  check('the average is what that sale was worth', day.avg_transaction, 200)
  check('nothing on the 4th, its UTC date', getDailyMetrics('2026-12-04').transaction_count, 0)
  check(
    'shares are of the categories that earned',
    getCategoryBreakdown(...DEC).map((c) => [c.category_name, c.percentage]),
    [
      ['Pain', 100],
      ['Antibiotics', 0]
    ]
  )
  const r = generateSalesReport(...DEC)
  check(
    'methods',
    r.payment_methods.sort((a, b) => a.method.localeCompare(b.method)),
    [
      { method: 'card', count: 1, amount: 236 },
      { method: 'cash', count: 0, amount: -1180 }
    ]
  )
  check(
    'report, P&L and dashboard agree',
    r.total_sales,
    plFigures(generateProfitLossReport(...DEC))[0]
  )
  check('the report average is of sales too', r.avg_transaction, 200)
}

console.log('\nEvery day of a trend is there, sales or not')
{
  novemberSale()
  const week = getPeriodMetrics('2026-11-18', '2026-11-24')
  check(
    'seven days',
    week.map((d) => d.date),
    [
      '2026-11-18',
      '2026-11-19',
      '2026-11-20',
      '2026-11-21',
      '2026-11-22',
      '2026-11-23',
      '2026-11-24'
    ]
  )
  check(
    'zeros around the sale',
    week.map((d) => d.total_sales),
    [0, 0, 1000, 0, 0, 0, 0]
  )
}

console.log('\nRefunds of a line add up to the line')
{
  const line = {
    quantity: 30,
    line_total: 99.9,
    discount_amount: 0,
    tax_amount: 15.24,
    cost_price: 2
  }
  const each = Array.from({ length: 30 }, (_, i) => refundLineAmounts(line, 1, i))
  check('VAT, one unit at a time', cents(each.reduce((s, r) => s + r.tax, 0)), 15.24)
  check('money, one unit at a time', cents(each.reduce((s, r) => s + r.gross, 0)), 99.9)
  const uneven = { ...line, line_total: 100 }
  check(
    'in uneven parts',
    cents(
      [
        [7, 0],
        [11, 7],
        [12, 18]
      ].reduce((s, [q, a]) => s + refundLineAmounts(uneven, q, a).gross, 0)
    ),
    100
  )

  // Stored as the old pricing did, at a rounded 0.51 each: 15.30 in all.
  const db = openAppDb(dbIndex.initDb)
  insertProduct(db, 'p1')
  insertSale(db, {
    id: 's1',
    at: local(11, 20),
    lines: [{ product: 'p1', quantity: 30, total: 99.9, tax: 15.24, cost: 2 }]
  })
  for (let i = 0; i < 30; i++) {
    insertRefund(db, {
      id: `r${i}`,
      sale: 's1',
      at: local(12, 5, 8, i),
      items: [['p1', 1]],
      total: 3.33,
      tax: 0.51,
      full: i === 29
    })
  }
  const r = generateSalesReport(NOV[0], DEC[1])
  check(
    'the books reverse the VAT the sale had',
    [r.total_vat, r.total_sales, r.total_profit],
    [0, 0, 0]
  )
}

console.log('\nThe refund on the books is the money handed back')
{
  const db = openAppDb(dbIndex.initDb)
  insertProduct(db, 'p1')
  insertProduct(db, 'p2')
  insertSale(db, {
    id: 's1',
    at: local(11, 20),
    lines: [
      { product: 'p1', quantity: 1, total: 600, discount: 60 },
      { product: 'p2', quantity: 1, total: 400, discount: 40 }
    ]
  })
  // An old version refunded the undiscounted price.
  insertRefund(db, {
    id: 'r1',
    sale: 's1',
    at: local(12, 5),
    items: [
      ['p1', 1],
      ['p2', 1]
    ],
    total: 1000,
    full: true
  })
  check('not what it would be priced at today', generateSalesReport(...DEC).total_refunded, 1000)
}

console.log('\nA day range takes the right rows, however the timestamp was stored')
{
  const db = openAppDb(dbIndex.initDb)
  insertProduct(db, 'p1')
  const at = {
    before: local(12, 4, 23, 59),
    first: local(12, 5, 0, 0),
    last: new Date(2026, 11, 5, 23, 59, 59, 999),
    after: local(12, 6, 0, 0)
  }
  for (const [name, date] of Object.entries(at)) {
    const lines = [{ product: 'p1', quantity: 1, total: 100 }]
    insertSale(db, { id: `iso-${name}`, at: date, lines })
    // As SQLite's datetime('now') writes it.
    insertSale(db, {
      id: `sqlite-${name}`,
      at: date.toISOString().slice(0, 19).replace('T', ' '),
      lines
    })
  }
  const { sales } = saleLedger(db, { start: '2026-12-05', end: '2026-12-05' })
  check('the 5th, midnight to midnight', sales.map((s) => s.id).sort(), [
    'iso-first',
    'iso-last',
    'sqlite-first',
    'sqlite-last'
  ])
  check('all of them on that day', [...new Set(sales.map((s) => s.date))], ['2026-12-05'])
  check('the dashboard counts the same', getDailyMetrics('2026-12-05').transaction_count, 4)
  const plan = db
    .prepare(
      `EXPLAIN QUERY PLAN SELECT * FROM sales WHERE ${ledger.COUNTED_SALE}
       ${ledger.inLocalDays('created_at', { start: '2026-12-05', end: '2026-12-05' }).sql}`
    )
    .all('', '', '', '')
  check('by the index on created_at', /idx_sales_created/.test(plan[0].detail), true)
}

console.log('\nRe-aggregating a range gives what a full rebuild gives')
{
  const db = novemberSale()
  const all = () => db.prepare('SELECT * FROM product_sales_daily ORDER BY date, product_id').all()
  const full = all()
  check('one row for the sale, one for the refund', full.length, 2)
  check(
    'days covered',
    aggregation.aggregateDateRange('2026-11-15', '2026-12-10').daysProcessed,
    26
  )
  check('unchanged', all(), full)
}

console.log('\nRows written under the old rule are rebuilt once')
{
  const db = novemberSale()
  // What an existing install holds: the refund taken off November, nothing in
  // December, and a row left over from a sale that is no longer there.
  const oldRows = () => {
    db.prepare('DELETE FROM product_sales_daily').run()
    db.prepare(`INSERT INTO product_sales_daily VALUES ('2026-11-20', 'p1', 0, 0, 0, 0)`).run()
    db.prepare(`INSERT INTO product_sales_daily VALUES ('2026-10-02', 'p1', 3, 300, 240, 60)`).run()
  }
  const rows = () =>
    db
      .prepare(
        'SELECT date, quantity_sold, revenue, cost, profit FROM product_sales_daily ORDER BY date'
      )
      .all()
  const right = [
    { date: '2026-11-20', quantity_sold: 10, revenue: 1000, cost: 800, profit: 200 },
    { date: '2026-12-05', quantity_sold: -10, revenue: -1000, cost: -800, profit: -200 }
  ]
  oldRows()

  // Interrupted: the connection closes (a shutdown, a restore) before the end.
  const interrupted = upgrade.rebuildRollupOnce(db)
  db.open = false
  check('a closed database stops it', await interrupted, { rebuilt: false })
  db.open = true
  const marker = () =>
    db.prepare(`SELECT value FROM settings WHERE key = 'rollup_refunds_by_paid_date'`).all()
  check('and it is not marked done', marker(), [])

  check('the next start does it', await upgrade.rebuildRollupOnce(db), { rebuilt: true })
  check('both months right, the stray row gone', rows(), right)
  check('recorded in settings', marker(), [{ value: '1' }])

  oldRows()
  const untouched = rows()
  check('a later start leaves the rows alone', await upgrade.rebuildRollupOnce(db), {
    rebuilt: false
  })
  check('(they are as they were)', rows(), untouched)
}
{
  const db = openAppDb(dbIndex.initDb)
  check('a new install has nothing to rebuild', await upgrade.rebuildRollupOnce(db), {
    rebuilt: true
  })
}

finish()
