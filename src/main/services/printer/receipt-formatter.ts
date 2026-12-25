import { PrinterHandle } from './thermal-printer'
import { EscPosBuilder } from './escpos-builder'
import { getDatabase } from '../database'
import { amountRow, buildReceipt, formatReceiptDateTime } from '../../../shared/receipt'
import { round2 } from '../../../shared/money'

export interface ReceiptData {
  sale: {
    id: string
    receipt_number: string
    created_at: string
    subtotal: number
    tax_amount: number
    discount_amount: number
    total: number
    payment_method: string
    cash_received: number
    card_received?: number | null
    change_given: number
    customer_name?: string
    customer_phone?: string
  }
  items: Array<{
    product_name: string
    quantity: number
    unit_price: number
    line_total: number
  }>
  user: {
    full_name: string
  }
}

/** Format and print receipt */
export async function printReceipt(
  handle: PrinterHandle,
  data: ReceiptData,
  options?: { reprint?: boolean }
): Promise<void> {
  const db = getDatabase()
  const get = (key: string): string | undefined =>
    (
      db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as
        | { value: string }
        | undefined
    )?.value

  const width = handle.width

  // Built from the shared layout so the printout is byte-for-byte the text the
  // cashier previewed. Styling (bold / double size) is applied per line here.
  const lines = buildReceipt({
    sale: data.sale,
    items: data.items,
    cashierName: data.user.full_name,
    business: {
      name: get('business_name') || 'PharmaPOS',
      address: get('business_address'),
      phone: get('business_phone'),
      footer: get('receipt_footer'),
      currency: get('currency_symbol') || 'Rs.',
      vatRate: get('vat_rate')
    },
    width,
    reprint: options?.reprint
  })

  const b = new EscPosBuilder()

  for (const l of lines) {
    b.align(l.align === 'center' ? 'CT' : 'LT')
    if (l.bold) b.bold(true)
    if (l.double) b.size(2, 2)
    b.text(l.text + '\n')
    if (l.double) b.size(1, 1)
    if (l.bold) b.bold(false)
  }

  b.align('LT').feed(4)
  b.cut()

  await handle.send(b.build())
}

/** Print shift report */
export async function printShiftReport(
  handle: PrinterHandle,
  shiftData: {
    shift_id: string
    user_name: string
    started_at: string
    ended_at: string
    opening_cash: number
    closing_cash: number
    /** Ignored: the report adds up its own lines, so the paper always balances. */
    expected_cash?: number
  }
): Promise<void> {
  const db = getDatabase()

  /**
   * The figures are computed HERE, from the shift's own rows.
   *
   * They used to be parameters. The only caller had no honest source for the
   * transaction count or the card split, so wiring this up (L6) would have meant
   * printing zeros on a report the cashier hands over with the drawer — worse
   * than not printing it. Voided sales are excluded. A fully refunded sale is
   * counted — its money was taken — and its refund appears among the refunds, the
   * way computeShiftExpectedCash sees the drawer; excluding it too took the refund
   * off twice.
   */
  const totals = db
    .prepare(
      `SELECT
         COUNT(*) as transaction_count,
         COALESCE(SUM(total), 0) as total_sales,
         COALESCE(SUM(cash_received - COALESCE(change_given, 0)), 0) as cash_sales,
         COALESCE(SUM(card_received), 0) as card_sales
       FROM sales
       WHERE shift_id = ? AND status IN ('completed', 'refunded')`
    )
    .get(shiftData.shift_id) as {
    transaction_count: number
    total_sales: number
    cash_sales: number
    card_sales: number
  }

  // Cash and card apart: only the cash part left the drawer.
  const refunds = db
    .prepare(
      `SELECT COALESCE(SUM(cash_refunded), 0) as cash,
              COALESCE(SUM(total_refunded - cash_refunded), 0) as card
       FROM sale_refunds WHERE shift_id = ?`
    )
    .get(shiftData.shift_id) as { cash: number; card: number }

  const movements = db
    .prepare(
      `SELECT type, amount, reason, created_at FROM cash_movements
       WHERE shift_id = ? ORDER BY created_at, rowid`
    )
    .all(shiftData.shift_id) as Array<{
    type: 'in' | 'out'
    amount: number
    reason: string
    created_at: string
  }>
  const moved = (type: 'in' | 'out'): number =>
    round2(movements.filter((m) => m.type === type).reduce((sum, m) => sum + m.amount, 0))
  const cashIn = moved('in')
  const cashOut = moved('out')

  // The same sum as computeShiftExpectedCash, from the very figures printed.
  const expected = round2(
    shiftData.opening_cash + totals.cash_sales + cashIn - cashOut - refunds.cash
  )
  const difference = round2(shiftData.closing_cash - expected)

  const currency =
    (
      db.prepare('SELECT value FROM settings WHERE key = ?').get('currency_symbol') as
        | { value: string }
        | undefined
    )?.value || 'Rs.'

  const width = handle.width
  const line = '-'.repeat(width) + '\n'
  const money = (amount: number): string => `${currency}${amount.toFixed(2)}`
  // amountRow never cuts the right-hand side. The old row gave it 40% of the paper,
  // which on 58mm lost "SHORT" from a difference of Rs. 10,000 or more.
  const row = (label: string, value: string): string => amountRow(label, value, width) + '\n'

  const b = new EscPosBuilder()
  b.align('CT')
    .bold(true)
    .size(2, 2)
    .text('SHIFT REPORT\n')
    .bold(false)
    .size(1, 1)
    .text(line)
    .align('LT')
    .text(`Cashier: ${shiftData.user_name}\n`)
    .text(`Started: ${formatReceiptDateTime(shiftData.started_at)}\n`)
    .text(`Ended: ${formatReceiptDateTime(shiftData.ended_at)}\n`)
    .text(line)
    // Laid out as the sum it is, so whoever counts the drawer can check it by hand.
    .text('CASH DRAWER\n')
    .text(row('Opening Cash:', money(shiftData.opening_cash)))
    .text(row('+ Cash Sales:', money(totals.cash_sales)))
    .text(row('+ Cash In:', money(cashIn)))
    .text(row('- Cash Out:', money(cashOut)))
    .text(row('- Cash Refunds:', money(refunds.cash)))
    .text(row('= Expected Cash:', money(expected)))
    .text(row('Counted Cash:', money(shiftData.closing_cash)))
    .bold(true)
    .text(
      row(
        'Difference:',
        difference === 0
          ? 'BALANCED'
          : `${money(Math.abs(difference))} ${difference > 0 ? 'OVER' : 'SHORT'}`
      )
    )
    .bold(false)
    .text(line)

  if (movements.length > 0) {
    b.text('CASH IN / OUT\n')
    for (const m of movements) {
      const time = formatReceiptDateTime(m.created_at).slice(-5)
      b.text(row(`${time} ${m.type === 'in' ? 'IN' : 'OUT'}`, money(m.amount)))
      // On a line of its own, so the amount can never push the reason off the paper.
      b.text(`  ${m.reason}\n`)
    }
    b.text(line)
  }

  b.text('SALES SUMMARY\n')
    .text(row('Transactions:', totals.transaction_count.toString()))
    .text(row('Total Sales:', money(totals.total_sales)))
    .text(row('Paid in Cash:', money(totals.cash_sales)))
    .text(row('Paid by Card:', money(totals.card_sales)))
    .text(row('Refunds in Cash:', money(refunds.cash)))
    .text(row('Refunds to Card:', money(refunds.card)))
    .text(line)
    .align('CT')
    .text('End of Shift Report\n')
    .feed(2)
    .cut()

  await handle.send(b.build())
}
