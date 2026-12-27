import { basketLineTax, isAtLeast, round2 } from '../../shared/money'
import { isTenderTooHigh, saleDiscountAmount } from '../../shared/sale-totals'
import { sellableStockSql, TILL_PRICE_SQL } from '../../shared/product-search'

/**
 * Checks a sale before it is written, and works out every figure on it.
 *
 * `createSale` used to store whatever the renderer sent: an empty cart, half a
 * tablet, a total that did not follow from the lines, a tender short of it, or
 * a price from a basket held since before the price changed. Everything is now
 * recomputed here from the catalogue and the settings, and a sale that does not
 * agree is refused with a message the cashier can act on.
 *
 * No Electron or better-sqlite3 imports, so the unit tests can run it against
 * `node:sqlite`.
 */

interface SqlHandle {
  prepare(sql: string): { get(...params: unknown[]): unknown }
}

export interface SaleRequestItem {
  product_id: string
  product_name: string
  quantity: number
  unit_price: number
  line_total: number
}

export interface SaleRequest {
  items: SaleRequestItem[]
  subtotal: number
  discount_amount: number
  discount_type: 'percentage' | 'fixed' | null
  discount_value: number
  tax_amount: number
  total: number
  payment_method: 'cash' | 'card' | 'mixed'
  cash_received: number
  card_received: number
  change_given: number
}

export interface CheckedLine {
  product_id: string
  /** The catalogue's name at this moment, for snapshotting onto the sale. */
  product_name: string
  quantity: number
  unit_price: number
  line_total: number
  /** This line's share of the sale-level discount. */
  discount_amount: number
  /** VAT in what is paid for the line. */
  tax_amount: number
}

export interface CheckedSale {
  lines: CheckedLine[]
  subtotal: number
  discount_amount: number
  tax_amount: number
  total: number
  cash_received: number
  card_received: number
  change_given: number
  vat_rate: number
}

/** One cent apart is rounding, more is not. A missing or non-numeric amount never matches. */
const sameMoney = (a: number, b: number): boolean =>
  Number.isFinite(a - b) && round2(Math.abs(a - b)) <= 0.01

export function checkSale(db: SqlHandle, sale: SaleRequest): CheckedSale {
  const setting = (key: string): string | undefined =>
    (
      db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as
        | { value: string }
        | undefined
    )?.value
  const symbol = setting('currency_symbol') || 'Rs.'
  const money = (n: number): string => `${symbol} ${Number(n).toFixed(2)}`

  if (!Array.isArray(sale.items) || sale.items.length === 0) {
    throw new Error('There is nothing in this sale. Add an item first.')
  }

  // ── Lines, against the catalogue as it is now ───────────────────────────────
  const quote = db.prepare(
    `SELECT p.name, p.is_active, ${sellableStockSql('p.id')} AS available,
            ${TILL_PRICE_SQL} AS price
     FROM products p WHERE p.id = ?`
  )
  const wanted = new Map<string, number>()
  const priced = sale.items.map((item) => {
    const product = quote.get(item.product_id) as
      | { name: string; is_active: number; available: number; price: number }
      | undefined
    if (!product) {
      throw new Error(
        `${item.product_name || 'An item'} is no longer in the catalogue. Remove it from the sale.`
      )
    }
    const { name } = product
    if (product.is_active !== 1) {
      throw new Error(`${name} has been discontinued and cannot be sold. Remove it from the sale.`)
    }
    if (!Number.isInteger(item.quantity) || item.quantity <= 0) {
      throw new Error(`The quantity of ${name} must be a whole number above 0`)
    }

    // Before the price: once the batch it was quoted from is gone the price
    // changes too, and "out of stock" is the reason the cashier needs. Counted
    // across the sale, in case one product is on two lines.
    const needed = (wanted.get(item.product_id) ?? 0) + item.quantity
    wanted.set(item.product_id, needed)
    if (needed > product.available) {
      throw new Error(
        `Insufficient sellable stock of ${name}: ${needed} needed, ${product.available} available (expired batches are excluded)`
      )
    }

    // The price of the batch FEFO takes first, whatever the quantity: a line
    // that runs on into a second batch is charged the quoted price throughout.
    if (!(Math.abs(item.unit_price - product.price) <= 0.005)) {
      throw new Error(
        `The price of ${name} is now ${money(product.price)}, but this sale has it at ` +
          `${money(item.unit_price)}. Remove it from the sale and add it again.`
      )
    }
    const lineTotal = round2(product.price * item.quantity)
    if (!sameMoney(item.line_total, lineTotal)) {
      throw new Error(
        `${item.quantity} × ${name} comes to ${money(lineTotal)}, not ${money(item.line_total)}. ` +
          'Remove it from the sale and add it again.'
      )
    }
    return {
      product_id: item.product_id,
      product_name: name,
      quantity: item.quantity,
      unit_price: product.price,
      line_total: lineTotal
    }
  })

  // ── Totals ──────────────────────────────────────────────────────────────────
  const mustMatch = (label: string, sent: number, actual: number): void => {
    if (sameMoney(sent, actual)) return
    throw new Error(
      `The ${label} should be ${money(actual)}, not ${money(sent)}. ` +
        'Press Cancel, then Pay again. If it keeps happening, restart PharmaPOS.'
    )
  }

  const subtotal = round2(priced.reduce((sum, l) => sum + l.line_total, 0))
  mustMatch('subtotal', sale.subtotal, subtotal)

  const discount = saleDiscountAmount(
    subtotal,
    sale.discount_type ? { type: sale.discount_type, value: sale.discount_value } : null
  )
  mustMatch('discount', sale.discount_amount, discount)

  // One global VAT rate, extracted from the tax-inclusive prices after the
  // discount is shared across the lines: VAT is due on what the customer paid.
  // Extracting it from the pre-discount line totals stored 152.54 of VAT on a
  // Rs. 1000 basket sold for 900 at 18% — 15.25 more than was collected — and
  // booked the discount as revenue.
  const vatRate = parseFloat(setting('vat_rate') ?? '0') || 0
  const basket = basketLineTax(
    priced.map((l) => l.line_total),
    discount,
    vatRate
  )
  mustMatch('VAT', sale.tax_amount, basket.tax)

  const total = round2(subtotal - discount)
  mustMatch('total', sale.total, total)

  return {
    lines: priced.map((line, i) => ({
      ...line,
      discount_amount: basket.discounts[i],
      tax_amount: basket.taxes[i]
    })),
    subtotal,
    discount_amount: discount,
    tax_amount: basket.tax,
    total,
    ...checkTender(sale, total, money, mustMatch),
    vat_rate: vatRate
  }
}

/** What was handed over, and the change: enough, plausible, and adding up. */
function checkTender(
  sale: SaleRequest,
  total: number,
  money: (n: number) => string,
  mustMatch: (label: string, sent: number, actual: number) => void
): { cash_received: number; card_received: number; change_given: number } {
  const cash = round2(sale.cash_received)
  const card = round2(sale.card_received)
  let change = 0
  let received: { cash_received: number; card_received: number }

  if (sale.payment_method === 'cash') {
    if (!isAtLeast(cash, total)) {
      throw new Error(`Insufficient cash. Need ${money(total - cash)} more.`)
    }
    if (isTenderTooHigh(cash, total)) {
      throw new Error(
        `${money(cash)} is far more than the total. Clear it and enter the cash the customer gave you.`
      )
    }
    change = round2(Math.max(0, cash - total))
    received = { cash_received: cash, card_received: 0 }
  } else if (sale.payment_method === 'card') {
    mustMatch('card amount', card, total)
    received = { cash_received: 0, card_received: total }
  } else if (sale.payment_method === 'mixed') {
    if (cash < 0 || card < 0) throw new Error('Cash and card amounts cannot be below 0')
    mustMatch('cash and card together', round2(cash + card), total)
    received = { cash_received: cash, card_received: round2(total - cash) }
  } else {
    throw new Error('Choose how the sale is paid: cash or card')
  }

  mustMatch('change', sale.change_given, change)
  return { ...received, change_given: change }
}
