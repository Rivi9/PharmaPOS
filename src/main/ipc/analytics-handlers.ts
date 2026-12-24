import { ipcMain } from 'electron'
import { IPC_CHANNELS } from './channels'
import { withPermission } from './middleware'
import { aggregateDailySales, runIncrementalAggregation } from '../services/analytics/aggregation'
import { rollupReady } from '../services/analytics/rollup-upgrade'
import {
  getDailyMetrics,
  getPeriodMetrics,
  getTopProducts,
  getCategoryBreakdown,
  getLowStockAlerts,
  getExpiryAlerts
} from '../services/analytics/queries'
import {
  generateSalesReport,
  generateInventoryValuation,
  generateProfitLossReport
} from '../services/analytics/reports'

/**
 * For figures read from product_sales_daily: right after an update it may still be
 * being rebuilt, and half of it under the old rules is worse than a short wait.
 */
async function fromRollup<T>(read: () => T): Promise<T> {
  await rollupReady()
  return read()
}

export function registerAnalyticsHandlers(): void {
  // Dashboard queries — reports:view
  ipcMain.handle(
    IPC_CHANNELS.ANALYTICS_DAILY_METRICS,
    (_event, { date }: { date: string }) => {
      return withPermission(_event, 'reports:view', () =>
        fromRollup(() => getDailyMetrics(date))
      )
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.ANALYTICS_PERIOD_METRICS,
    (
      _event,
      { startDate, endDate }: { startDate: string; endDate: string }
    ) => {
      return withPermission(_event, 'reports:view', () =>
        fromRollup(() => getPeriodMetrics(startDate, endDate))
      )
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.ANALYTICS_TOP_PRODUCTS,
    (
      _event,
      {
        startDate,
        endDate,
        limit
      }: { startDate: string; endDate: string; limit?: number }
    ) => {
      return withPermission(_event, 'reports:view', () =>
        fromRollup(() => getTopProducts(startDate, endDate, limit))
      )
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.ANALYTICS_CATEGORY_BREAKDOWN,
    (
      _event,
      { startDate, endDate }: { startDate: string; endDate: string }
    ) => {
      return withPermission(_event, 'reports:view', () =>
        fromRollup(() => getCategoryBreakdown(startDate, endDate))
      )
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.ANALYTICS_LOW_STOCK_ALERTS,
    (_event) => {
      return withPermission(_event, 'reports:view', () => getLowStockAlerts())
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.ANALYTICS_EXPIRY_ALERTS,
    (_event, { daysAhead }: { daysAhead?: number }) => {
      return withPermission(_event, 'reports:view', () => getExpiryAlerts(daysAhead))
    }
  )

  // Aggregation control — reports:generate
  ipcMain.handle(
    IPC_CHANNELS.ANALYTICS_RUN_AGGREGATION,
    (_event, { date }: { date?: string }) => {
      return withPermission(_event, 'reports:generate', () => {
        if (date) {
          return aggregateDailySales(date)
        } else {
          return runIncrementalAggregation()
        }
      })
    }
  )

  // Reports — reports:generate
  ipcMain.handle(
    IPC_CHANNELS.ANALYTICS_SALES_REPORT,
    (
      _event,
      { startDate, endDate }: { startDate: string; endDate: string }
    ) => {
      return withPermission(_event, 'reports:generate', () =>
        generateSalesReport(startDate, endDate)
      )
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.ANALYTICS_INVENTORY_VALUATION,
    (_event) => {
      return withPermission(_event, 'reports:generate', () => generateInventoryValuation())
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.ANALYTICS_PROFIT_LOSS_REPORT,
    (
      _event,
      { startDate, endDate }: { startDate: string; endDate: string }
    ) => {
      return withPermission(_event, 'reports:generate', () =>
        fromRollup(() => generateProfitLossReport(startDate, endDate))
      )
    }
  )
}
