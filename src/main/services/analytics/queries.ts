import { getDatabase } from '../database'
import { localDateOffset, localDaysBetween } from '../../../shared/dates'
import { round2 } from '../../../shared/money'
import { COUNTED_SALE, inLocalDays } from './ledger'
import type {
  DailySalesMetric,
  TopProduct,
  CategoryBreakdown,
  LowStockAlert,
  ExpiryAlert
} from '../../../renderer/src/types/analytics'

/**
 * Get aggregated metrics for a specific date
 */
export function getDailyMetrics(date: string): DailySalesMetric | null {
  return getPeriodMetrics(date, date)[0] ?? null
}

/**
 * Get metrics for every day of a date range (for trend charts), including the
 * days nothing was sold: those are zeros, not gaps the chart draws a line across.
 *
 * total_sales is NET: revenue excluding VAT, after discounts and after the
 * refunds paid that day — the same figure the P&L and the Sales Report call net
 * sales. It is negative on a day that paid back more than it took.
 *
 * transaction_count counts sales, not refunds, and avg_transaction is what those
 * sales were worth. Refunds stay out of it: one paid today for last month's sale
 * says nothing about the size of today's.
 */
export function getPeriodMetrics(startDate: string, endDate: string): DailySalesMetric[] {
  const db = getDatabase()

  // Two passes, each grouped by day, and joined here. NEVER join
  // product_sales_daily to sales in SQL: one row per product against one row per
  // sale is a cartesian product, and every SUM came back multiplied by the day's
  // transaction count. The scalar subquery that replaced it read the whole sales
  // table again for each day of the range.
  const rollup = db
    .prepare(
      `
    SELECT
      date,
      SUM(revenue) as total_sales,
      SUM(profit) as total_profit,
      SUM(cost) as total_cost,
      SUM(quantity_sold) as items_sold
    FROM product_sales_daily
    WHERE date BETWEEN ? AND ?
    GROUP BY date
  `
    )
    .all(startDate, endDate) as Array<
    Pick<DailySalesMetric, 'date' | 'total_sales' | 'total_profit' | 'total_cost' | 'items_sold'>
  >

  // On the local date, which is how product_sales_daily is keyed; the UTC date
  // moved 00:00–05:29 to the day before.
  const inRange = inLocalDays('created_at', { start: startDate, end: endDate })
  const sales = db
    .prepare(
      `
    SELECT
      date(created_at, 'localtime') as date,
      COUNT(*) as transaction_count,
      SUM(total - tax_amount) as net
    FROM sales
    WHERE ${COUNTED_SALE} ${inRange.sql}
    GROUP BY 1
  `
    )
    .all(...inRange.params) as Array<{ date: string; transaction_count: number; net: number }>

  const rollupByDay = new Map(rollup.map((r) => [r.date, r]))
  const salesByDay = new Map(sales.map((s) => [s.date, s]))

  return localDaysBetween(startDate, endDate).map((date) => {
    const money = rollupByDay.get(date)
    const sold = salesByDay.get(date)
    return {
      date,
      total_sales: round2(money?.total_sales ?? 0),
      total_profit: round2(money?.total_profit ?? 0),
      total_cost: round2(money?.total_cost ?? 0),
      transaction_count: sold?.transaction_count ?? 0,
      items_sold: money?.items_sold ?? 0,
      avg_transaction: sold ? round2(sold.net / sold.transaction_count) : 0
    }
  })
}

/**
 * Get top selling products for a date range, net of the refunds paid in it. A
 * product with more refunded than sold is negative, and comes last.
 */
export function getTopProducts(
  startDate: string,
  endDate: string,
  limit: number = 10
): TopProduct[] {
  const db = getDatabase()

  const products = db
    .prepare(
      `
    SELECT
      psd.product_id,
      p.name as product_name,
      SUM(psd.quantity_sold) as total_quantity,
      ROUND(SUM(psd.revenue), 2) as total_revenue,
      ROUND(SUM(psd.profit), 2) as total_profit
    FROM product_sales_daily psd
    JOIN products p ON psd.product_id = p.id
    WHERE psd.date BETWEEN ? AND ?
    GROUP BY psd.product_id, p.name
    ORDER BY total_revenue DESC
    LIMIT ?
  `
    )
    .all(startDate, endDate, limit) as TopProduct[]

  return products
}

/**
 * Get sales breakdown by category for a date range, net of the refunds paid in it.
 *
 * `percentage` is the category's share of the categories that brought money in. A
 * category that refunded more than it sold is negative and has no share: counting
 * it in the total gave the others more than 100% between them.
 */
export function getCategoryBreakdown(startDate: string, endDate: string): CategoryBreakdown[] {
  const db = getDatabase()

  const breakdown = db
    .prepare(
      `
    WITH category_totals AS (
      SELECT
        COALESCE(c.id, 'uncategorized') as category_id,
        COALESCE(c.name, 'Uncategorized') as category_name,
        ROUND(SUM(psd.revenue), 2) as total_revenue,
        ROUND(SUM(psd.profit), 2) as total_profit
      FROM product_sales_daily psd
      JOIN products p ON psd.product_id = p.id
      LEFT JOIN categories c ON p.category_id = c.id
      WHERE psd.date BETWEEN ? AND ?
      GROUP BY c.id, c.name
    ),
    grand_total AS (
      SELECT SUM(total_revenue) as grand_total_revenue
      FROM category_totals
      WHERE total_revenue > 0
    )
    SELECT
      ct.category_id,
      ct.category_name,
      ct.total_revenue,
      ct.total_profit,
      CASE
        WHEN ct.total_revenue > 0 THEN ROUND((ct.total_revenue / gt.grand_total_revenue) * 100, 2)
        ELSE 0
      END as percentage
    FROM category_totals ct, grand_total gt
    ORDER BY ct.total_revenue DESC
  `
    )
    .all(startDate, endDate) as CategoryBreakdown[]

  return breakdown
}

/**
 * Get low stock alerts, most urgent first. All of them: a LIMIT 200 here made the
 * count on the Alerts tab stop at 200 without saying so. The panel decides how
 * many to draw.
 */
export function getLowStockAlerts(): LowStockAlert[] {
  const db = getDatabase()

  const alerts = db
    .prepare(
      `
    SELECT * FROM (
      SELECT
        p.id as product_id,
        p.name as product_name,
        COALESCE((
          SELECT SUM(b.quantity) FROM stock_batches b
          WHERE b.product_id = p.id AND b.quantity > 0
            AND (b.expiry_date IS NULL OR b.expiry_date = '' OR b.expiry_date >= date('now','localtime'))
        ), 0) as current_stock,
        p.reorder_level,
        p.reorder_qty
      FROM products p
      WHERE p.is_active = 1
        -- Only products that have ever been stocked. Counting never-stocked rows
        -- meant a partial catalogue import produced thousands of "low stock"
        -- alerts and buried the real reorder signals.
        AND EXISTS (SELECT 1 FROM stock_batches b WHERE b.product_id = p.id)
    )
    -- Wrapped so the computed stock can be filtered: with the aggregate replaced
    -- by a subquery this is no longer an aggregate query, so HAVING is invalid.
    WHERE current_stock <= reorder_level
    ORDER BY (current_stock - reorder_level) ASC
  `
    )
    .all() as LowStockAlert[]

  return alerts
}

/**
 * Get expiry alerts (batches expiring within 30 days)
 */
export function getExpiryAlerts(daysAhead: number = 30): ExpiryAlert[] {
  const db = getDatabase()

  // Local calendar days, both ends. The cutoff was the UTC date, and the count
  // subtracted julianday('now') — the current UTC instant, a fractional day —
  // then truncated with CAST, so from 05:30 local onwards every countdown was a
  // day short ("expires tomorrow" read 0 days) and the window's last day was
  // decided by the UTC calendar. Whole local dates on both sides now.
  const cutoffDate = localDateOffset(daysAhead)

  const alerts = db
    .prepare(
      `
    SELECT
      sb.id as batch_id,
      p.name as product_name,
      sb.batch_number,
      sb.quantity,
      sb.expiry_date,
      CAST(ROUND(julianday(date(sb.expiry_date)) - julianday(date('now', 'localtime'))) AS INTEGER)
        as days_until_expiry
    FROM stock_batches sb
    JOIN products p ON sb.product_id = p.id
    WHERE sb.expiry_date IS NOT NULL
      AND sb.expiry_date <> ''
      AND sb.expiry_date <= ?
      AND sb.quantity > 0
    ORDER BY sb.expiry_date ASC
  `
    )
    .all(cutoffDate) as ExpiryAlert[]

  return alerts
}
