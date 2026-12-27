import { test, expect, type Page } from '@playwright/test'
import { DatabaseSync } from 'node:sqlite'
import { launchApp, ipc, type LaunchedApp } from './helpers/app'
import { bootToPos } from './helpers/flows'
import { seedProduct, query, type SeededProduct } from './helpers/seed'
import { formatDisplayDate, localDateOffset, localDateString } from '../../src/shared/dates'

let ctx: LaunchedApp

test.beforeEach(async () => {
  ctx = await launchApp()
  await bootToPos(ctx.page)
})

test.afterEach(async () => {
  await ctx?.close()
})

/** A cash sale of 10 at Rs. 118 including 18% VAT, cost 80, `daysAgo` days ago. */
function seedOldSale(p: SeededProduct, daysAgo: number): string {
  const db = new DatabaseSync(ctx.dbPath)
  try {
    const [shift] = db.prepare('SELECT id, user_id FROM shifts LIMIT 1').all() as {
      id: string
      user_id: string
    }[]
    const at = new Date()
    at.setDate(at.getDate() - daysAgo)
    at.setHours(12, 0, 0, 0)
    db.prepare(
      `INSERT INTO sales (id, receipt_number, shift_id, user_id, subtotal, tax_amount, discount_amount,
                          total, payment_method, cash_received, change_given, status, created_at)
       VALUES ('old-sale', 'R-OLD-1', ?, ?, 1180, 180, 0, 1180, 'cash', 1180, 0, 'completed', ?)`
    ).run(shift.id, shift.user_id, at.toISOString())
    db.prepare(
      `INSERT INTO sale_items (id, sale_id, product_id, batch_id, quantity, unit_price, cost_price,
                               tax_rate, tax_amount, line_total, created_at)
       VALUES ('old-item', 'old-sale', ?, ?, 10, 118, 80, 18, 180, 1180, ?)`
    ).run(p.productId, p.batchId, at.toISOString())
    return localDateString(at)
  } finally {
    db.close()
  }
}

async function refundAll(page: Page, p: SeededProduct): Promise<void> {
  const result = await ipc(
    page,
    `window.electron.refund(${JSON.stringify({
      saleId: 'old-sale',
      items: [
        {
          product_id: p.productId,
          product_name: p.name,
          quantity: 10,
          unit_price: 118,
          line_total: 1180
        }
      ],
      reason: 'returned',
      restock: true
    })})`
  )
  expect(result).toMatchObject({ refund_id: expect.any(String) })
}

const salesReport = (
  page: Page,
  day: string
): Promise<{
  total_gross_sales: number
  total_vat: number
  total_refunded: number
  total_transactions: number
}> => page.evaluate((d) => window.electron.analytics.reports.generateSalesReport('x', d, d), day)

const openAnalytics = (page: Page): Promise<void> =>
  page.getByRole('button', { name: 'Analytics', exact: true }).click()

/**
 * The owner's rule: a refund is booked on the day it is paid, and the day of the
 * sale does not change. The arithmetic is in tests/unit/refund-dates.test.mjs;
 * this is the real refund, and the screen on a day that only paid money back.
 */
test('a refund today for an old sale leaves its day alone, and today goes below zero', async () => {
  const p = seedProduct(ctx.dbPath, { name: 'Amoxil 500mg', unitPrice: 118, costPrice: 80 })
  const saleDay = seedOldSale(p, 40)
  const before = await salesReport(ctx.page, saleDay)
  expect(before).toMatchObject({ total_gross_sales: 1180, total_vat: 180, total_transactions: 1 })

  await ipc(ctx.page, `window.electron.analytics.runAggregation('x', ${JSON.stringify(saleDay)})`)
  const revenue = (day: string): Promise<number> =>
    ctx.page.evaluate(
      async (d) =>
        (await window.electron.analytics.reports.generateProfitLossReport('x', d, d)).total_revenue,
      day
    )
  expect(await revenue(saleDay)).toBe(1000)

  await refundAll(ctx.page, p)

  // Straight away, before Analytics re-aggregates anything.
  expect(await revenue(saleDay)).toBe(1000)
  expect(await revenue(localDateString())).toBe(-1000)
  expect(await salesReport(ctx.page, saleDay)).toEqual(before)
  expect(await salesReport(ctx.page, localDateString())).toMatchObject({
    total_refunded: 1180,
    total_vat: -180,
    total_transactions: 0
  })

  await openAnalytics(ctx.page)
  const main = ctx.page.getByRole('main')
  await expect(main.getByText('Rs. -1000.00').first()).toBeVisible()
  await expect(main.getByText('excl. VAT, after refunds · 0 sales')).toBeVisible()
  await expect(main.getByText('Refunds exceed sales')).toBeVisible()
  await expect(main.getByText('More returned than sold')).toBeVisible()
  await expect(main.getByText('10 more units returned than sold')).toBeVisible()
  await expect(main.getByText('Per sale', { exact: true })).toBeVisible()
  // Seven days on the axis, today included: not one skipped, and none running
  // into the next, on the narrowest till as well.
  const axis = main.locator('.recharts-xAxis-tick-labels .recharts-cartesian-axis-tick-value')
  for (const width of [1366, 1024]) {
    await ctx.app.evaluate(({ BrowserWindow }, w) => {
      const window = BrowserWindow.getAllWindows()[0]
      window.unmaximize()
      window.setContentSize(w, 700)
    }, width)
    await expect.poll(() => ctx.page.evaluate(() => window.innerWidth)).toBe(width)
    await expect(axis).toHaveCount(7)
    await expect
      .poll(() =>
        axis.evaluateAll((labels) => {
          const boxes = labels.map((label) => label.getBoundingClientRect())
          return Math.min(...boxes.slice(1).map((box, i) => box.left - boxes[i].right))
        })
      )
      .toBeGreaterThan(4)
  }
  await expect(axis.first()).toHaveText(
    formatDisplayDate(localDateOffset(-6)).replace(/ \d{4}$/, '')
  )
})

test('figures that cannot be loaded say so, and can be tried again', async () => {
  await ctx.app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler('analytics:period-metrics')
    ipcMain.handle('analytics:period-metrics', () => {
      throw new Error('disk I/O error')
    })
  })
  await openAnalytics(ctx.page)
  const alert = ctx.page.getByRole('alert').filter({ hasText: 'Could not load the figures' })
  await expect(alert).toContainText('disk I/O error')
  // Not a dashboard of zeros that reads like a day without sales.
  await expect(ctx.page.getByText('Net Sales', { exact: true })).toHaveCount(0)

  await ctx.app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler('analytics:period-metrics')
    ipcMain.handle('analytics:period-metrics', () => [])
  })
  await alert.getByRole('button', { name: 'Try again' }).click()
  await expect(ctx.page.getByText('Net Sales', { exact: true })).toBeVisible()
  await expect(alert).toHaveCount(0)
})

test('the last 7 days are seven days', async () => {
  await openAnalytics(ctx.page)
  await ctx.page.getByRole('tab', { name: 'Reports' }).click()
  await ctx.page.getByRole('button', { name: 'Last 7 days' }).click()
  await expect(ctx.page.locator('#report-start-date')).toHaveText(
    formatDisplayDate(localDateOffset(-6))
  )
  await expect(ctx.page.locator('#report-end-date')).toHaveText(
    formatDisplayDate(localDateString())
  )
  await ctx.page.getByRole('button', { name: 'Last 30 days' }).click()
  await expect(ctx.page.locator('#report-start-date')).toHaveText(
    formatDisplayDate(localDateOffset(-29))
  )
})

test('the first start records that the daily sales follow the current rules', async () => {
  await expect
    .poll(() =>
      query(ctx.dbPath, "SELECT value FROM settings WHERE key = 'rollup_refunds_by_paid_date'")
    )
    .toEqual([{ value: '1' }])
})
