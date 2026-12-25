import type { jsPDF } from 'jspdf'
import { formatDisplayDate, localDateString } from '../../../shared/dates'
import {
  drawCallout,
  drawKpiGrid,
  drawMeter,
  drawReportTable,
  drawSectionTitle,
  ensureSpace,
  finishReport,
  formatMoney,
  formatPercent as pct,
  formatPeriod,
  signTone,
  startReport,
  type ReportMeta
} from './pdf-theme'

// The Analytics → Reports PDFs. Layout and colours come from ./pdf-theme so the
// three reports share one design; the figures are exactly what the backend
// report channels return.
//
// Any of them can be negative: a refund counts on the day it was paid, so a day or
// a month that paid back more than it took is below zero.

/** `|| 0` turns -0, which prints as "-0.00", into 0. */
const fmt = (amount: number, sym: string): string => formatMoney(amount || 0, sym)

/** A margin is a share of revenue; with none, or less than none, there isn't one. */
const margin = (percent: number, revenue: number): string => (revenue > 0 ? pct(percent) : 'n/a')

/** `2026-12` → `Dec 2026`. */
const formatMonth = (month: string): string => formatDisplayDate(`${month}-01`).replace(/^1 /, '')

// ── Local types mirroring the backend report shapes ───────────────────────────

export interface SalesReportData {
  start_date: string
  end_date: string
  /** Net: excluding VAT, after discounts and refunds — the dashboard's and the P&L's basis. */
  total_sales: number
  /** VAT included, less the refunds paid in the period. */
  total_gross_sales: number
  /** VAT in the sales less the VAT in the refunds. */
  total_vat: number
  /** Refunds paid in the period, VAT included. A positive amount. */
  total_refunded: number
  total_profit: number
  total_cost: number
  total_transactions: number
  total_items_sold: number
  avg_transaction: number
  daily_breakdown: {
    date: string
    sales: number
    refunds: number
    profit: number
    transactions: number
  }[]
  top_products: { product_name: string; quantity: number; revenue: number; profit: number }[]
  payment_methods: { method: string; count: number; amount: number }[]
}

export interface InventoryValuationData {
  total_value: number
  total_cost: number
  total_items: number
  expired_value: number
  expired_cost: number
  expired_units: number
  by_category: {
    category_name: string
    item_count: number
    total_quantity: number
    total_value: number
    total_cost: number
  }[]
  by_product: {
    product_name: string
    discontinued: boolean
    quantity: number
    cost_per_unit: number
    unit_price: number
    total_cost: number
    total_value: number
  }[]
}

export interface ProfitLossData {
  start_date: string
  end_date: string
  total_revenue: number
  total_cost: number
  gross_profit: number
  gross_margin_percent: number
  by_category: {
    category_name: string
    revenue: number
    cost: number
    profit: number
    margin_percent: number
  }[]
  by_month: { month: string; revenue: number; cost: number; profit: number }[]
}

// ── Sales Report PDF ──────────────────────────────────────────────────────────

export function buildSalesPdf(data: SalesReportData, businessName: string, sym: string): jsPDF {
  const meta: ReportMeta = {
    businessName,
    title: 'Sales Report',
    period: formatPeriod(data.start_date, data.end_date)
  }
  const report = startReport(meta)
  const doc = report.doc
  let y = report.y

  y = drawKpiGrid(
    doc,
    [
      // Net of VAT, discounts and refunds — the dashboard's and the P&L's basis.
      {
        label: 'Net Sales (ex VAT)',
        value: fmt(data.total_sales, sym),
        valueTone: signTone(data.total_sales)
      },
      {
        label: 'VAT',
        value: fmt(data.total_vat, sym),
        tone: 'neutral',
        valueTone: signTone(data.total_vat)
      },
      {
        label: 'Gross Sales (incl. VAT)',
        value: fmt(data.total_gross_sales, sym),
        valueTone: signTone(data.total_gross_sales)
      },
      {
        label: 'Refunds Paid (incl. VAT)',
        value: fmt(data.total_refunded, sym),
        tone: data.total_refunded > 0 ? 'warning' : 'neutral'
      },
      { label: 'Total Cost', value: fmt(data.total_cost, sym), tone: 'neutral' },
      {
        label: 'Total Profit',
        value: fmt(data.total_profit, sym),
        tone: data.total_profit < 0 ? 'destructive' : 'success',
        valueTone: signTone(data.total_profit)
      },
      { label: 'Transactions', value: String(data.total_transactions), tone: 'info' },
      { label: 'Items Sold', value: String(data.total_items_sold), tone: 'info' },
      { label: 'Avg. Sale (net)', value: fmt(data.avg_transaction, sym) }
    ],
    y,
    3
  )

  if (data.total_refunded > 0) {
    y = drawCallout(
      doc,
      {
        tone: 'info',
        lines: [
          'Refunds count on the day they were paid, whenever the sale was. They are already taken ' +
            'off the sales, VAT, cost, profit and items shown here.'
        ]
      },
      y - 2
    )
  }

  y = drawSectionTitle(doc, 'Daily Sales Breakdown', y)
  y = drawReportTable(doc, {
    startY: y,
    head: ['Date', 'Net Sales', 'Refunds Paid', 'Profit', 'Transactions'],
    body: data.daily_breakdown.map((r) => [
      formatDisplayDate(r.date),
      fmt(r.sales, sym),
      fmt(r.refunds, sym),
      fmt(r.profit, sym),
      String(r.transactions)
    ]),
    cellTone: (i, col) => {
      const day = data.daily_breakdown[i]
      return col === 1 ? signTone(day.sales) : col === 3 ? signTone(day.profit) : undefined
    },
    emptyText: 'No sales in this period'
  })

  y = ensureSpace(doc, y, 40)
  y = drawSectionTitle(doc, 'Top 10 Products by Net Revenue', y)
  y = drawReportTable(doc, {
    startY: y,
    head: ['Product', 'Qty Sold', 'Net Revenue', 'Profit'],
    body: data.top_products.map((r) => [
      r.product_name,
      String(r.quantity),
      fmt(r.revenue, sym),
      fmt(r.profit, sym)
    ]),
    cellTone: (i, col) => {
      const product = data.top_products[i]
      return col === 2
        ? signTone(product.revenue)
        : col === 3
          ? signTone(product.profit)
          : undefined
    },
    emptyText: 'No products sold in this period'
  })

  y = ensureSpace(doc, y, 40)
  y = drawSectionTitle(doc, 'Payment Methods', y)
  drawReportTable(doc, {
    startY: y,
    head: ['Method', 'Count', 'Amount (incl. VAT)'],
    body: data.payment_methods.map((r) => [
      r.method.replace('_', ' ').toUpperCase(),
      String(r.count),
      fmt(r.amount, sym)
    ]),
    cellTone: (i, col) => (col === 2 ? signTone(data.payment_methods[i].amount) : undefined),
    emptyText: 'No payments in this period'
  })

  return finishReport(doc, meta)
}

// ── Inventory Valuation PDF ───────────────────────────────────────────────────

export function buildInventoryPdf(
  data: InventoryValuationData,
  businessName: string,
  sym: string
): jsPDF {
  const meta: ReportMeta = {
    businessName,
    title: 'Inventory Valuation Report',
    period: `As of ${formatDisplayDate(localDateString())}`
  }
  const report = startReport(meta)
  const doc = report.doc
  let y = report.y

  y = drawKpiGrid(
    doc,
    [
      { label: 'Total Stock Value', value: fmt(data.total_value, sym) },
      { label: 'Total Cost Value', value: fmt(data.total_cost, sym), tone: 'neutral' },
      { label: 'Products in Stock', value: String(data.total_items), tone: 'info' }
    ],
    y,
    3
  )

  // Potential margin
  const potentialMargin =
    data.total_value > 0 ? ((data.total_value - data.total_cost) / data.total_value) * 100 : 0
  // Sellable stock only. The figures above used to include expired batches and
  // batches already sold to zero, valued at the product's current price rather
  // than what each batch cost — so "Total Stock Value" counted goods that cannot
  // legally be sold as an asset (H28).
  y = drawCallout(
    doc,
    {
      tone: 'info',
      lines: [
        `Potential Gross Margin: ${pct(potentialMargin)}  ·  Potential Profit: ${fmt(data.total_value - data.total_cost, sym)}`,
        'Figures cover sellable stock only: quantity remaining, not past its expiry, priced per batch.',
        // Only when there are some: most shops will never see this line.
        ...(data.by_product.some((p) => p.discontinued)
          ? ['Discontinued products count until their stock is gone, and are marked.']
          : [])
      ]
    },
    y - 2
  )
  if (data.expired_units > 0) {
    y = drawCallout(
      doc,
      {
        tone: 'destructive',
        title: 'Expired stock',
        lines: [
          `Excluded as expired: ${data.expired_units} unit${data.expired_units === 1 ? '' : 's'} — ` +
            `${fmt(data.expired_cost, sym)} at cost, ${fmt(data.expired_value, sym)} at retail. Write these off.`
        ]
      },
      y - 2
    )
  }
  y += 2

  y = drawSectionTitle(doc, 'By Category', y)
  y = drawReportTable(doc, {
    startY: y,
    head: ['Category', 'Products', 'Total Qty', 'Cost Value', 'Retail Value'],
    body: data.by_category.map((r) => [
      r.category_name,
      String(r.item_count),
      String(r.total_quantity),
      fmt(r.total_cost, sym),
      fmt(r.total_value, sym)
    ]),
    emptyText: 'No sellable stock'
  })

  y = ensureSpace(doc, y, 50)
  y = drawSectionTitle(doc, 'Product Breakdown', y)
  drawReportTable(doc, {
    startY: y,
    head: ['Product', 'Qty', 'Cost/Unit', 'Sell Price', 'Total Cost', 'Total Value'],
    body: data.by_product.map((r) => [
      r.discontinued ? `${r.product_name} (discontinued)` : r.product_name,
      String(r.quantity),
      fmt(r.cost_per_unit, sym),
      fmt(r.unit_price, sym),
      fmt(r.total_cost, sym),
      fmt(r.total_value, sym)
    ]),
    fontSize: 7.5,
    columnStyles: { 0: { cellWidth: 50 } },
    emptyText: 'No sellable stock'
  })

  return finishReport(doc, meta)
}

// ── Profit & Loss PDF ─────────────────────────────────────────────────────────

export function buildProfitLossPdf(data: ProfitLossData, businessName: string, sym: string): jsPDF {
  const meta: ReportMeta = {
    businessName,
    title: 'Profit & Loss Statement',
    period: formatPeriod(data.start_date, data.end_date)
  }
  const report = startReport(meta)
  const doc = report.doc
  let y = report.y

  const loss = data.gross_profit < 0
  y = drawKpiGrid(
    doc,
    [
      {
        label: 'Net Revenue (ex VAT)',
        value: fmt(data.total_revenue, sym),
        valueTone: signTone(data.total_revenue)
      },
      { label: 'Total Cost', value: fmt(data.total_cost, sym), tone: 'neutral' },
      {
        label: 'Gross Profit',
        value: fmt(data.gross_profit, sym),
        tone: loss ? 'destructive' : 'success',
        valueTone: signTone(data.gross_profit)
      },
      {
        label: 'Gross Margin',
        value: margin(data.gross_margin_percent, data.total_revenue),
        tone: loss ? 'destructive' : 'success',
        valueTone: signTone(data.gross_margin_percent)
      }
    ],
    y,
    4
  )

  // Profit indicator bar, when there is revenue for the profit to be a share of.
  if (data.total_revenue > 0) {
    const profitRatio = Math.min(data.gross_profit / data.total_revenue, 1)
    y = drawMeter(
      doc,
      {
        label: 'Gross profit as a share of revenue',
        value: pct(profitRatio * 100),
        ratio: profitRatio,
        tone: loss ? 'destructive' : 'success'
      },
      y - 2
    )
  }

  y = drawSectionTitle(doc, 'Profit by Category', y)
  y = drawReportTable(doc, {
    startY: y,
    head: ['Category', 'Net Revenue', 'Cost', 'Gross Profit', 'Margin %'],
    body: data.by_category.map((r) => [
      r.category_name,
      fmt(r.revenue, sym),
      fmt(r.cost, sym),
      fmt(r.profit, sym),
      margin(r.margin_percent, r.revenue)
    ]),
    cellTone: (i, col) => {
      const category = data.by_category[i]
      return col === 1
        ? signTone(category.revenue)
        : col >= 3
          ? signTone(category.profit)
          : undefined
    },
    emptyText: 'No sales in this period'
  })

  if (data.by_month.length > 0) {
    y = ensureSpace(doc, y, 50)
    y = drawSectionTitle(doc, 'Monthly Trend', y)
    drawReportTable(doc, {
      startY: y,
      head: ['Month', 'Net Revenue', 'Cost', 'Gross Profit'],
      body: data.by_month.map((r) => [
        formatMonth(r.month),
        fmt(r.revenue, sym),
        fmt(r.cost, sym),
        fmt(r.profit, sym)
      ]),
      cellTone: (i, col) => {
        const month = data.by_month[i]
        return col === 1 ? signTone(month.revenue) : col === 3 ? signTone(month.profit) : undefined
      },
      foot: [
        'TOTAL',
        fmt(data.total_revenue, sym),
        fmt(data.total_cost, sym),
        fmt(data.gross_profit, sym)
      ]
    })
  }

  return finishReport(doc, meta)
}
