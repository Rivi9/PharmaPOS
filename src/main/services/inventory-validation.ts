import { round2 } from '../../shared/money'

/**
 * Value rules for products and batches.
 *
 * H14: nothing validated on this side and the schema has no CHECK constraints,
 * so a negative price or negative stock was storable through a direct IPC call —
 * and a negative unit price makes every total, VAT figure and shift
 * reconciliation downstream of it wrong.
 *
 * Separate from inventory.ts so the Excel import can run the same rules row by
 * row and name the row: left to the write, one bad value aborted the whole
 * import with no row number.
 */
export function assertMoney(
  label: string,
  value: unknown,
  { required = true } = {}
): number | null {
  if (value === undefined || value === null || value === '' || Number.isNaN(value)) {
    if (required) throw new Error(`${label} is required`)
    return null
  }
  const amount = Number(value)
  if (!Number.isFinite(amount)) throw new Error(`${label} must be a number`)
  if (amount < 0) throw new Error(`${label} cannot be negative`)
  // Beyond this the REAL column starts losing cents, and it is far past any real
  // pharmacy price — so it is a typo, not a transaction.
  if (amount > 100_000_000) throw new Error(`${label} is implausibly large`)
  return round2(amount)
}

export function assertQuantity(label: string, value: unknown): number {
  const qty = Number(value)
  if (!Number.isFinite(qty)) throw new Error(`${label} must be a number`)
  if (qty < 0) throw new Error(`${label} cannot be negative`)
  if (!Number.isInteger(qty)) throw new Error(`${label} must be a whole number`)
  if (qty > 1_000_000) throw new Error(`${label} is implausibly large`)
  return qty
}

/**
 * H12: expiry was never validated anywhere. A typo of `2025` for `2035` silently
 * makes a full batch unsellable (FEFO excludes expired stock); `20265` sorts as a
 * far-future date and defeats every expiry alert the pharmacy relies on.
 *
 * An expiry already in the past is allowed on purpose — stock does expire while
 * it is on the shelf, and the operator has to be able to record what is really
 * there. What is rejected is a date that cannot be true.
 */
export function assertExpiryDate(value: string | null | undefined): string | null {
  if (value === undefined || value === null || value.trim() === '') return null
  const text = value.trim()
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    throw new Error('Expiry date must be in YYYY-MM-DD form')
  }
  const parsed = new Date(text + 'T00:00:00')
  if (Number.isNaN(parsed.getTime()) || !text.startsWith(String(parsed.getFullYear()))) {
    throw new Error(`"${text}" is not a real date`)
  }
  const year = parsed.getFullYear()
  const thisYear = new Date().getFullYear()
  if (year < thisYear - 20) throw new Error('Expiry date is too far in the past to be real')
  if (year > thisYear + 30) throw new Error('Expiry date is too far in the future to be real')
  return text
}

/** Names are the operator's only handle on a row; a blank one is unusable. */
export function assertName(label: string, value: unknown): string {
  const name = String(value ?? '').trim()
  if (!name) throw new Error(`${label} is required`)
  if (name.length > 200) throw new Error(`${label} is too long`)
  return name
}
