import { round2 } from '../../../shared/money'
import { utcBoundsOfLocalDays } from '../../../shared/dates'

/**
 * The sales ledger: what each sale line and each refund contributed, in money.
 *
 * Every figure the reports show — the dashboard, the Sales Report, the P&L and
 * the `product_sales_daily` rollup they read — is derived from the functions in
 * this file, so they cannot drift apart. Before, `createSale`, the void, the
 * refund, the nightly rebuild and the Sales Report each did their own arithmetic:
 * the sale ignored the sale-level discount, the void reversed the gross while the
 * sale had added the net, the rebuild forgot refunds, and the Sales Report
 * ignored partial refunds — four reports, four different "sales" figures for
 * the same day.
 *
 * Conventions:
 * - `gross` is money the customer paid (VAT included, after the sale discount).
 * - `net` is `gross - tax`: revenue. VAT is owed to the revenue authority.
 * - A refund is booked on the day it is PAID, and the sale it reverses stays
 *   counted on its own day. A sale of Rs. 1180 in November refunded in December
 *   leaves November at 1180 with one transaction, and December shows 1180
 *   refunded and VAT of -180. Refunds used to be booked on the day of the sale,
 *   so a refund today rewrote a month whose VAT had already been filed, and
 *   appeared in neither month as a refund.
 * - A refund always takes back revenue and VAT. It takes back COST only when the
 *   goods went back into stock (`restock`): then the shop has them to sell again
 *   and only the margin is lost. Goods that were thrown away were still paid for,
 *   so their cost stays in the P&L and the whole refund comes off the profit.
 * - Transactions are sales, never refunds. Voided sales count for nothing: a sale
 *   can only be voided on its own day, so no reported day changes.
 * - Dates are LOCAL calendar dates (`date(created_at, 'localtime')`): the shop
 *   runs at UTC+5:30, and a sale at 02:00 belongs to the day it was rung up.
 *
 * No Electron or better-sqlite3 imports, so the unit tests can run it against
 * `node:sqlite`, and the schema migration can run it before the app is up.
 */

/** The statement surface shared by better-sqlite3 and node:sqlite. */
interface Statement {
  all(...params: unknown[]): unknown[]
  run(...params: unknown[]): unknown
}
export interface SqlHandle {
  prepare(sql: string): Statement
}

/** A `sale_items` row, as far as money is concerned. */
export interface LedgerLine {
  quantity: number
  line_total: number
  /** This line's share of the sale-level discount. */
  discount_amount: number
  tax_amount: number
  cost_price: number
}

export interface LedgerAmounts {
  gross: number
  tax: number
  net: number
  cost: number
  profit: number
}

/** What one sale line added to the books. */
export function saleLineAmounts(line: LedgerLine): LedgerAmounts {
  const gross = round2(line.line_total - (line.discount_amount ?? 0))
  const tax = round2(line.tax_amount ?? 0)
  const net = round2(gross - tax)
  const cost = round2((line.cost_price ?? 0) * line.quantity)
  return { gross, tax, net, cost, profit: round2(net - cost) }
}

/**
 * What refunding `quantity` units of a line gives back — priced from the line as
 * sold (after its discount share), never from the caller — when
 * `alreadyRefunded` units of it have been refunded before.
 *
 * Each refund is the value of all units refunded so far less the value of those
 * refunded before it. Rounding every refund on its own drifts: 30 units carrying
 * 15.24 of VAT, refunded one at a time at a rounded 0.51, gave back 15.30. This
 * way the refunds of a line always add up to the line.
 */
export function refundLineAmounts(
  line: LedgerLine,
  quantity: number,
  alreadyRefunded = 0
): LedgerAmounts {
  if (!(line.quantity > 0)) return { gross: 0, tax: 0, net: 0, cost: 0, profit: 0 }
  const paid = line.line_total - (line.discount_amount ?? 0)
  const share = (amount: number, units: number): number => round2((amount / line.quantity) * units)
  const upTo = alreadyRefunded + quantity
  const gross = round2(share(paid, upTo) - share(paid, alreadyRefunded))
  const tax = round2(
    share(line.tax_amount ?? 0, upTo) - share(line.tax_amount ?? 0, alreadyRefunded)
  )
  const net = round2(gross - tax)
  const cost = round2((line.cost_price ?? 0) * quantity)
  return { gross, tax, net, cost, profit: round2(net - cost) }
}

export interface LedgerEntry extends LedgerAmounts {
  /** Local calendar date: of the sale, or for a refund the day it was paid. */
  date: string
  sale_id: string
  product_id: string
  /** How the sale was paid; a refund goes back the same way. */
  payment_method: string
  /** Units: positive for a sale line, negative for a refund. Money likewise. */
  quantity: number
  kind: 'sale' | 'refund'
}

export interface LedgerSale {
  id: string
  date: string
  payment_method: string
}

export interface LocalDayRange {
  /** Local calendar dates, `YYYY-MM-DD`, both included. */
  start: string
  end: string
}

/**
 * The sales that count: `+` keeps SQLite off the index on status. Nearly every
 * sale is 'completed', so that index finds the whole table, but without
 * statistics the planner prefers it to the one on `created_at`.
 */
export const COUNTED_SALE = `+status IN ('completed', 'refunded')`

/**
 * `AND` conditions that keep the rows whose `column` (a stored UTC timestamp)
 * falls on a local day in `range`, answerable from an index on the column.
 *
 * Timestamps are stored as `2026-12-24T18:30:00.000Z`, but a row written by
 * SQLite's `datetime('now')` has a space for the `T`, and a space sorts first. So
 * the bare comparisons, which the index can use, take in the whole first UTC day,
 * and the normalised ones cut it to the exact second.
 */
export function inLocalDays(
  column: string,
  range: LocalDayRange
): { sql: string; params: string[] } {
  const { from, to } = utcBoundsOfLocalDays(range.start, range.end)
  const exact = `replace(${column}, ' ', 'T')`
  return {
    sql: `AND ${column} >= ? AND ${column} < ? AND ${exact} >= ? AND ${exact} < ?`,
    params: [from.slice(0, 10), to, from, to]
  }
}

type SoldLine = LedgerLine & { id: string; sale_id: string; product_id: string }

const SOLD_LINE_COLUMNS = `si.id, si.sale_id, si.product_id, si.quantity, si.line_total,
              COALESCE(si.discount_amount, 0) AS discount_amount,
              COALESCE(si.tax_amount, 0) AS tax_amount,
              COALESCE(si.cost_price, 0) AS cost_price`

export interface RefundedItem {
  /** The `sale_items` line. Refunds from before it was recorded name only the product. */
  sale_item_id?: string
  product_id: string
  quantity: number
}

/**
 * The units each refund gave back. A malformed historical row gives none: it must
 * not block a legitimate refund, or a report.
 */
export function refundedItems(items: string): RefundedItem[] {
  try {
    const parsed = JSON.parse(items)
    if (!Array.isArray(parsed)) return []
    return parsed
      .map((i) => ({
        sale_item_id: i?.sale_item_id,
        product_id: i?.product_id,
        quantity: Number(i?.quantity)
      }))
      .filter((i) => i.quantity > 0)
  } catch {
    return []
  }
}

/**
 * The sale lines a refund's units came from: the one rule for it, shared by
 * `createRefund`, the reports and Batch History.
 *
 * `lines` are the sale's lines in the order they were rung up. An item that names
 * its line is taken from it. An older item, which names only the product, was
 * always taken from that product's first line, so it is counted there, and on the
 * next line if the first cannot hold it.
 *
 * `refunded` is the units refunded so far by line id, and is added to. Go through
 * a sale's refunds oldest first: `before`, the units of the line refunded earlier,
 * decides what these are worth (`refundLineAmounts`) and which batch they are from.
 */
export function assignRefund<L extends { id: string; product_id: string; quantity: number }>(
  lines: L[],
  items: RefundedItem[],
  refunded: Map<string, number>
): Array<{ line: L; quantity: number; before: number }> {
  const parts: Array<{ line: L; quantity: number; before: number }> = []
  const take = (line: L, quantity: number): void => {
    const before = refunded.get(line.id) ?? 0
    refunded.set(line.id, before + quantity)
    parts.push({ line, quantity, before })
  }
  for (const item of items) {
    const named = item.sale_item_id && lines.find((l) => l.id === item.sale_item_id)
    if (named) {
      take(named, item.quantity)
      continue
    }
    let left = item.quantity
    for (const line of lines) {
      if (line.product_id !== item.product_id) continue
      const quantity = Math.min(left, line.quantity - (refunded.get(line.id) ?? 0))
      if (quantity <= 0) continue
      take(line, quantity)
      left -= quantity
    }
  }
  return parts
}

/**
 * Everything the books say about the local days in `range` (or about all of
 * them): the sales rung up on those days, and the refunds PAID on those days,
 * whenever their sale was. A refund's entries are negative.
 *
 * A refunded sale is a sale like any other here, whether part or all of it came
 * back: it happened, on its own day. Only voided sales are left out.
 */
export function saleLedger(
  db: SqlHandle,
  range?: LocalDayRange
): { sales: LedgerSale[]; entries: LedgerEntry[] } {
  const sold = range ? inLocalDays('s.created_at', range) : { sql: '', params: [] }

  const sales = db
    .prepare(
      `SELECT s.id, date(s.created_at, 'localtime') AS date, s.payment_method
       FROM sales s WHERE ${COUNTED_SALE} ${sold.sql}`
    )
    .all(...sold.params) as LedgerSale[]
  const saleById = new Map(sales.map((s) => [s.id, s]))

  // CROSS JOIN fixes the join order: the days first, then each sale's lines. Left
  // to choose, SQLite may walk all of sale_items to find one day's.
  const lines = db
    .prepare(
      `SELECT ${SOLD_LINE_COLUMNS}
       FROM sales s CROSS JOIN sale_items si ON si.sale_id = s.id
       WHERE ${COUNTED_SALE} ${sold.sql}`
    )
    .all(...sold.params) as SoldLine[]

  const entries: LedgerEntry[] = []
  for (const line of lines) {
    const sale = saleById.get(line.sale_id)!
    entries.push({
      ...saleLineAmounts(line),
      date: sale.date,
      sale_id: line.sale_id,
      product_id: line.product_id,
      payment_method: sale.payment_method,
      quantity: line.quantity,
      kind: 'sale'
    })
  }
  for (const entry of refundEntries(db, range)) entries.push(entry)

  return { sales, entries }
}

/** The refunds paid on the local days in `range`, one entry per sale line. */
function refundEntries(db: SqlHandle, range?: LocalDayRange): LedgerEntry[] {
  const paid = range ? inLocalDays('created_at', range) : { sql: '', params: [] }
  const refundedSales = `SELECT sale_id FROM sale_refunds WHERE 1 = 1 ${paid.sql}`

  // Every refund of those sales, not only the ones in range: what a refund gives
  // back depends on the units refunded before it (refundLineAmounts).
  const refunds = db
    .prepare(
      `SELECT r.id, r.sale_id, r.items, r.total_refunded, r.restock, s.payment_method,
              date(r.created_at, 'localtime') AS date
       FROM sale_refunds r JOIN sales s ON s.id = r.sale_id
       WHERE ${COUNTED_SALE} AND r.sale_id IN (${refundedSales})
       ORDER BY r.sale_id, r.created_at, r.rowid`
    )
    .all(...paid.params) as Array<{
    id: string
    sale_id: string
    items: string
    total_refunded: number
    restock: number
    payment_method: string
    date: string
  }>
  if (refunds.length === 0) return []

  const linesOf = new Map<string, SoldLine[]>()
  const lines = db
    .prepare(
      `SELECT ${SOLD_LINE_COLUMNS}
       FROM sale_items si WHERE si.sale_id IN (${refundedSales})
       ORDER BY si.sale_id, si.rowid`
    )
    .all(...paid.params) as SoldLine[]
  for (const line of lines) {
    const list = linesOf.get(line.sale_id)
    if (list) list.push(line)
    else linesOf.set(line.sale_id, [line])
  }

  const entries: LedgerEntry[] = []
  const alreadyRefunded = new Map<string, number>()
  for (const refund of refunds) {
    const priced = assignRefund(
      linesOf.get(refund.sale_id) ?? [],
      refundedItems(refund.items),
      alreadyRefunded
    ).map(({ line, quantity, before }) => ({
      product_id: line.product_id,
      quantity,
      back: refundLineAmounts(line, quantity, before)
    }))
    if (range && (refund.date < range.start || refund.date > range.end)) continue

    // The gross is the money that was handed back, as recorded, so the reports
    // agree with the drawer and the Sales screen even for a refund priced by an
    // older version. Any difference from today's pricing goes on the largest item.
    // The VAT stays the line's own share: that is what the sale declared.
    const largest = priced.reduce((a, b) => (b.back.gross > a.back.gross ? b : a), priced[0])
    const difference = round2(
      refund.total_refunded - priced.reduce((sum, p) => sum + p.back.gross, 0)
    )
    for (const item of priced) {
      const gross = round2(item.back.gross + (item === largest ? difference : 0))
      const net = round2(gross - item.back.tax)
      const cost = refund.restock ? item.back.cost : 0
      entries.push({
        gross: -gross,
        tax: -item.back.tax,
        net: -net,
        cost: -cost,
        profit: -round2(net - cost),
        date: refund.date,
        sale_id: refund.sale_id,
        product_id: item.product_id,
        payment_method: refund.payment_method,
        quantity: -item.quantity,
        kind: 'refund'
      })
    }
  }
  return entries
}

/**
 * Rebuild `product_sales_daily` from the sales and refunds themselves, for the
 * local dates in `range` (or for everything). Idempotent: the rows for the range
 * are replaced, never added to. The caller owns the transaction.
 *
 * A row is what was sold of a product that day less what was refunded that day,
 * so it goes negative on a day with more refunds than sales.
 */
export function rebuildProductSalesDaily(db: SqlHandle, range?: LocalDayRange): number {
  const { entries } = saleLedger(db, range)

  const rows = new Map<
    string,
    { date: string; product_id: string; qty: number; net: number; cost: number; profit: number }
  >()
  for (const e of entries) {
    const key = `${e.date}\u0000${e.product_id}`
    const row = rows.get(key) ?? {
      date: e.date,
      product_id: e.product_id,
      qty: 0,
      net: 0,
      cost: 0,
      profit: 0
    }
    row.qty += e.quantity
    row.net += e.net
    row.cost += e.cost
    row.profit += e.profit
    rows.set(key, row)
  }

  if (range) {
    db.prepare('DELETE FROM product_sales_daily WHERE date BETWEEN ? AND ?').run(
      range.start,
      range.end
    )
  } else {
    db.prepare('DELETE FROM product_sales_daily').run()
  }

  const insert = db.prepare(
    `INSERT INTO product_sales_daily (date, product_id, quantity_sold, revenue, cost, profit)
     VALUES (?, ?, ?, ?, ?, ?)`
  )
  for (const r of rows.values()) {
    insert.run(r.date, r.product_id, r.qty, round2(r.net), round2(r.cost), round2(r.profit))
  }
  return rows.size
}
