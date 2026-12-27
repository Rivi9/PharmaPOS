import { round2 } from '../../../shared/money'
import {
  assignRefund,
  refundedItems,
  saleLineAmounts,
  type LedgerLine,
  type SqlHandle
} from './ledger'

/** One sale line's draw on a batch, for the recall trail and the batch's margin. */
export interface BatchSale {
  sale_id: string
  receipt_number: string
  created_at: string
  status: string
  /** Units this sale took from the batch. */
  quantity: number
  /** Of those, the units refunded since. */
  refunded_quantity: number
  cost_price: number
  /** What the customer was charged for each, VAT included. */
  selling_price: number
}

/**
 * Every sale that drew on a batch, and what the batch has earned.
 *
 * The totals follow the ledger (./ledger.ts): revenue is what the customer paid
 * for the units they kept, net of VAT and of the sale discount, and a refund takes
 * back the cost only when the units went back into stock. They used to be the
 * charged price times the units dispensed, so a batch bought at 80 and sold at 118
 * including VAT showed the VAT as margin, and nothing changed when units came back.
 *
 * Voided sales are listed, so the recall trail is complete, but count for nothing.
 */
export function batchSales(
  db: SqlHandle,
  batchId: string
): {
  sold: BatchSale[]
  totals: { quantitySold: number; revenue: number; cost: number; margin: number }
} {
  const rows = db
    .prepare(
      `SELECT s.id AS sale_id, s.receipt_number, s.created_at, s.status,
              sib.sale_item_id, sib.quantity, sib.cost_price, sib.selling_price,
              si.quantity AS line_quantity, si.line_total,
              COALESCE(si.discount_amount, 0) AS discount_amount,
              COALESCE(si.tax_amount, 0) AS tax_amount
       FROM sale_item_batches sib
       JOIN sales s ON s.id = sib.sale_id
       JOIN sale_items si ON si.id = sib.sale_item_id
       WHERE sib.batch_id = ?
       ORDER BY s.created_at DESC`
    )
    .all(batchId) as Array<
    Omit<BatchSale, 'refunded_quantity'> &
      Omit<LedgerLine, 'quantity' | 'cost_price'> & {
        sale_item_id: string
        line_quantity: number
      }
  >

  // All the batches of those lines, in the order the units were dispensed. A refund
  // returns units in that order, so which batch they came from depends on it.
  const draws = new Map<string, Array<{ batch_id: string; quantity: number }>>()
  const siblings = db
    .prepare(
      `SELECT sale_item_id, batch_id, quantity FROM sale_item_batches
       WHERE sale_id IN (SELECT sale_id FROM sale_item_batches WHERE batch_id = ?)
       ORDER BY rowid`
    )
    .all(batchId) as Array<{ sale_item_id: string; batch_id: string; quantity: number }>
  for (const draw of siblings) {
    draws.set(draw.sale_item_id, [...(draws.get(draw.sale_item_id) ?? []), draw])
  }

  const linesOf = new Map<string, Array<{ id: string; product_id: string; quantity: number }>>()
  const lineRows = db
    .prepare(
      `SELECT id, sale_id, product_id, quantity FROM sale_items
       WHERE sale_id IN (SELECT sale_id FROM sale_item_batches WHERE batch_id = ?)
       ORDER BY rowid`
    )
    .all(batchId) as Array<{ id: string; sale_id: string; product_id: string; quantity: number }>
  for (const line of lineRows) {
    linesOf.set(line.sale_id, [...(linesOf.get(line.sale_id) ?? []), line])
  }

  // Each sale line's refunds, oldest first.
  const refunds = new Map<string, Array<{ quantity: number; restocked: boolean }>>()
  const refunded = new Map<string, number>()
  const refundRows = db
    .prepare(
      `SELECT sale_id, items, restock FROM sale_refunds
       WHERE sale_id IN (SELECT sale_id FROM sale_item_batches WHERE batch_id = ?)
       ORDER BY created_at, rowid`
    )
    .all(batchId) as Array<{ sale_id: string; items: string; restock: number }>
  for (const refund of refundRows) {
    const parts = assignRefund(
      linesOf.get(refund.sale_id) ?? [],
      refundedItems(refund.items),
      refunded
    )
    for (const { line, quantity } of parts) {
      const list = refunds.get(line.id) ?? []
      list.push({ quantity, restocked: refund.restock === 1 })
      refunds.set(line.id, list)
    }
  }

  /** The units of this batch that came back, and those of them restocked. */
  const returned = (row: (typeof rows)[number]): { units: number; restocked: number } => {
    const back = { units: 0, restocked: 0 }
    // This batch gave the units from `first` up to `last` of the line.
    let first = 0
    for (const draw of draws.get(row.sale_item_id) ?? []) {
      if (draw.batch_id === batchId) break
      first += draw.quantity
    }
    const last = first + row.quantity
    let from = 0
    for (const refund of refunds.get(row.sale_item_id) ?? []) {
      const to = from + refund.quantity
      const units = Math.max(Math.min(to, last) - Math.max(from, first), 0)
      back.units += units
      if (refund.restocked) back.restocked += units
      from = to
    }
    return back
  }

  let quantitySold = 0
  let revenue = 0
  let cost = 0
  const sold = rows.map((row): BatchSale => {
    const back = returned(row)
    if (row.status !== 'voided' && row.line_quantity > 0) {
      const kept = row.quantity - back.units
      const { net } = saleLineAmounts({ ...row, quantity: row.line_quantity })
      quantitySold += kept
      revenue += (net / row.line_quantity) * kept
      cost += row.cost_price * (row.quantity - back.restocked)
    }
    return {
      sale_id: row.sale_id,
      receipt_number: row.receipt_number,
      created_at: row.created_at,
      status: row.status,
      quantity: row.quantity,
      refunded_quantity: back.units,
      cost_price: row.cost_price,
      selling_price: row.selling_price
    }
  })

  return {
    sold,
    totals: {
      quantitySold,
      revenue: round2(revenue),
      cost: round2(cost),
      margin: round2(round2(revenue) - round2(cost))
    }
  }
}
