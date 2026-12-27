import { getDatabase } from '../database'
import { localDateString, localDateOffset, localDaysBetween } from '../../../shared/dates'
import { rebuildProductSalesDaily } from './ledger'

/**
 * Aggregates sales data for a specific date into product_sales_daily table.
 * This is the core analytics aggregation job that should run daily.
 *
 * Rebuilt from the sales ledger (./ledger.ts): local calendar date, net of VAT
 * and of the sale discount, less the refunds paid that day.
 */
export function aggregateDailySales(date?: string): { processed: number } {
  const db = getDatabase()
  const targetDate = date || localDateString()

  // One transaction, so a reader never sees the day deleted but not yet rebuilt.
  const processed = db.transaction(() =>
    rebuildProductSalesDaily(db, { start: targetDate, end: targetDate })
  )()
  return { processed }
}

/**
 * Run aggregation for a date range (useful for backfilling or historical corrections)
 */
export function aggregateDateRange(startDate: string, endDate: string): { daysProcessed: number } {
  // The whole range in one pass. A pass per day read the sales table once per
  // day, and Analytics runs this for the past week every time it opens.
  const db = getDatabase()
  db.transaction(() => rebuildProductSalesDaily(db, { start: startDate, end: endDate }))()
  return { daysProcessed: localDaysBetween(startDate, endDate).length }
}

/**
 * Get the last aggregated date
 */
export function getLastAggregatedDate(): string | null {
  const db = getDatabase()
  const result = db.prepare('SELECT MAX(date) as last_date FROM product_sales_daily').get() as {
    last_date: string | null
  }

  return result.last_date
}

/**
 * Run incremental aggregation (only missing dates since last aggregation)
 */
export function runIncrementalAggregation(): { daysProcessed: number } {
  const lastDate = getLastAggregatedDate()
  const today = localDateString()

  if (!lastDate) {
    // No previous aggregations, run for last 30 days
    const startDate = localDateOffset(-30)
    return aggregateDateRange(startDate, today)
  }

  // Re-aggregate a rolling window ending today, starting AT the last aggregated
  // date rather than the day after it. Starting at +1 meant that once any sale
  // happened today, startDate > today and the function returned immediately —
  // so a voided or corrected sale could never be reflected in the rollup.
  const windowStart = localDateOffset(-7)
  const startDate = lastDate < windowStart ? lastDate : windowStart

  return aggregateDateRange(startDate, today)
}
