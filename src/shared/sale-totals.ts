import { round2 } from './money'

/**
 * Checkout arithmetic shared by the till and the main process. The cart shows
 * these figures and `createSale` recomputes them, so they must be one function,
 * not two that agree today.
 */

export interface SaleDiscountInput {
  type: 'percentage' | 'fixed'
  value: number
}

/**
 * The amount a sale-level discount takes off.
 *
 * Clamped: an unclamped percentage above 100, or a fixed amount above the
 * subtotal, produced a negative total and negative tax.
 */
export function saleDiscountAmount(subtotal: number, discount: SaleDiscountInput | null): number {
  if (!discount || !Number.isFinite(discount.value)) return 0
  const raw =
    discount.type === 'percentage'
      ? (subtotal * Math.min(Math.max(discount.value, 0), 100)) / 100
      : Math.max(discount.value, 0)

  return round2(Math.min(raw, subtotal))
}

/** The largest note in circulation (Rs. 5,000). */
const LARGEST_NOTE = 5000

/**
 * Whether a cash tender is too large to be real: the change would be more than
 * two of the largest notes AND more than the sale itself.
 *
 * A barcode scanned into the cash field was accepted as Rs. 89 trillion. Nobody
 * hands over notes only to be given them back, so the change is what gives a
 * wrong amount away. The limit leaves room for two Rs. 5,000 notes on a Rs. 20
 * sale and for a bundle of notes on a large one, and no quick-tender button
 * reaches it.
 */
export function isTenderTooHigh(cashReceived: number, total: number): boolean {
  return cashReceived - total > Math.max(2 * LARGEST_NOTE, total)
}
