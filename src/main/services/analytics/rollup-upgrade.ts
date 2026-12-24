import { getDatabase } from '../database'
import { localDateOffset, parseStoredDate } from '../../../shared/dates'
import { rebuildProductSalesDaily, type SqlHandle } from './ledger'

/**
 * The one-off rebuild of `product_sales_daily` after an update that changes what
 * its rows mean.
 *
 * Refunds are now booked on the day they are paid (./ledger.ts). Rows written by
 * earlier versions have them taken off the day of the sale, and nothing would
 * ever correct those: Analytics only re-aggregates the past week.
 *
 * It must not hold the till up, so it is not part of a migration. It runs after
 * the window is open, a week of sales at a time, with a pause between weeks for
 * whatever the cashier is doing. Anything that reads the rollup waits for
 * `rollupReady()`, so nobody sees half of it under each rule.
 *
 * Safe to interrupt: each week is one transaction that replaces its own rows, and
 * the settings row that says "done" is written last. If the till is switched off
 * half way, the next start simply does it again.
 */
const DONE_KEY = 'rollup_refunds_by_paid_date'
const DAYS_AT_A_TIME = 7
const PAUSE_MS = 5

interface RollupDatabase extends SqlHandle {
  /** False once closed, for a shutdown or a restore. */
  readonly open: boolean
  transaction<T>(fn: () => T): () => T
}

export async function rebuildRollupOnce(db: RollupDatabase): Promise<{ rebuilt: boolean }> {
  const done = db.prepare('SELECT 1 FROM settings WHERE key = ?').all(DONE_KEY)
  if (done.length > 0) return { rebuilt: false }

  // The days that can hold a row: those with a sale, a refund, or an old row that
  // nothing accounts for any more.
  const [{ first, last }] = db
    .prepare(
      `SELECT MIN(day) AS first, MAX(day) AS last FROM (
         SELECT date(MIN(created_at), 'localtime') AS day FROM sales
         UNION ALL SELECT date(MAX(created_at), 'localtime') FROM sales
         UNION ALL SELECT date(MIN(created_at), 'localtime') FROM sale_refunds
         UNION ALL SELECT date(MAX(created_at), 'localtime') FROM sale_refunds
         UNION ALL SELECT MIN(date) FROM product_sales_daily
         UNION ALL SELECT MAX(date) FROM product_sales_daily
       )`
    )
    .all() as Array<{ first: string | null; last: string | null }>

  const from = parseStoredDate(first)
  if (from && last) {
    for (let offset = 0; ; offset += DAYS_AT_A_TIME) {
      const start = localDateOffset(offset, from)
      if (start > last) break
      await new Promise((resolve) => setTimeout(resolve, PAUSE_MS))
      // Keep to the connection this started on. getDatabase() would open the file
      // again, in the middle of a restore replacing it.
      if (!db.open) return { rebuilt: false }
      const end = localDateOffset(offset + DAYS_AT_A_TIME - 1, from)
      db.transaction(() => rebuildProductSalesDaily(db, { start, end }))()
    }
  }

  db.prepare(
    `INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, '1', datetime('now'))`
  ).run(DONE_KEY)
  return { rebuilt: true }
}

let ready: Promise<void> | null = null

/**
 * Resolves once `product_sales_daily` follows the current rules, starting the
 * rebuild if it has not run. A failure rejects, so the reader shows an error
 * instead of wrong figures, and the next call tries again.
 */
export function rollupReady(): Promise<void> {
  ready ??= rebuildRollupOnce(getDatabase()).then(
    ({ rebuilt }) => {
      if (rebuilt) console.log('[Rollup] Daily sales rebuilt: refunds are on the day they are paid')
    },
    (error) => {
      ready = null
      throw error
    }
  )
  return ready
}
