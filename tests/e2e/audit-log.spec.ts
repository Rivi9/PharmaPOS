import { test, expect } from '@playwright/test'
import { DatabaseSync } from 'node:sqlite'
import fs from 'fs'
import path from 'path'
import { localDateString } from '../../src/shared/dates'
import { launchApp, ipc, type LaunchedApp } from './helpers/app'
import { bootToPos } from './helpers/flows'
import { query } from './helpers/seed'

let ctx: LaunchedApp

test.beforeEach(async () => {
  ctx = await launchApp()
  await bootToPos(ctx.page)
})

test.afterEach(async () => {
  await ctx?.close()
})

const LONG_REASON =
  'Broken blister packs found at the back of the shelf during the monthly count, ' +
  'photographed and set aside for the supplier to collect on Tuesday'

/** `count` old entries, one a minute, the very oldest of them a stock adjustment. */
function seedAuditLog(count: number): void {
  const db = new DatabaseSync(ctx.dbPath)
  try {
    db.exec('BEGIN')
    const insert = db.prepare(
      `INSERT INTO audit_log (id, timestamp, user_id, user_name, action, entity_type, entity_id, details)
       VALUES (?, ?, NULL, 'Seeded User', ?, ?, ?, ?)`
    )
    const start = Date.now() - (count + 60) * 60_000
    for (let i = 0; i < count; i++) {
      const at = new Date(start + i * 60_000).toISOString()
      if (i === 0) {
        const details = JSON.stringify({ from: 100, to: 60, reason: LONG_REASON })
        insert.run(`seed-${i}`, at, 'STOCK_ADJUSTED', 'stock_batch', 'batch-7', details)
      } else {
        insert.run(`seed-${i}`, at, 'USER_LOGIN', 'user', `user-${i}`, null)
      }
    }
    db.exec('COMMIT')
  } finally {
    db.close()
  }
}

const auditTotal = (): number =>
  query<{ n: number }>(ctx.dbPath, 'SELECT COUNT(*) AS n FROM audit_log')[0].n

test('search covers the whole log, and a tapped row shows its details in full', async () => {
  seedAuditLog(130)
  await ctx.page.getByRole('button', { name: 'Audit', exact: true }).click()
  await expect(ctx.page.getByText(/Showing 1–50 of/)).toBeVisible()
  await ctx.page.getByRole('button', { name: 'Next' }).click()
  await expect(ctx.page.getByText(/Showing 51–100 of/)).toBeVisible()

  // The match is the oldest entry, on page 3; the search starts from page 1.
  await ctx.page.getByLabel('Search the audit log').fill('blister SHELF')
  const row = ctx.page.getByRole('row').filter({ hasText: 'STOCK_ADJUSTED' })
  await expect(row).toBeVisible()
  await expect(ctx.page.getByRole('row')).toHaveCount(2)
  await expect(ctx.page.getByText(/1 entry/)).toBeVisible()

  await row.click()
  const dialog = ctx.page.getByRole('dialog')
  await expect(dialog.getByText(LONG_REASON)).toBeVisible()
  await expect(dialog.getByText('batch-7')).toBeVisible()
  await dialog.getByRole('button', { name: 'Close' }).first().click()
  await expect(dialog).toBeHidden()

  await ctx.page.getByLabel('Search the audit log').fill('no such thing')
  await expect(ctx.page.getByText('No audit entries found')).toBeVisible()
  expect(ctx.errors).toEqual([])
})

test('the CSV export holds every entry, in local time, under a local-date name', async () => {
  seedAuditLog(10_250)
  const target = path.join(ctx.userDataDir, 'export.csv')
  await ctx.app.evaluate(({ dialog }, filePath) => {
    dialog.showSaveDialog = (async (_win: unknown, options: { defaultPath: string }) => {
      ;(globalThis as { savedAs?: string }).savedAs = options.defaultPath
      return { canceled: false, filePath }
    }) as never
  }, target)

  await ctx.page.getByRole('button', { name: 'Audit', exact: true }).click()
  await ctx.page.getByRole('button', { name: 'Export CSV' }).click()
  await expect(ctx.page.getByText('Audit log exported')).toBeVisible({ timeout: 20_000 })

  expect(await ctx.app.evaluate(() => (globalThis as { savedAs?: string }).savedAs)).toBe(
    `audit-log-${localDateString()}.csv`
  )
  const lines = fs.readFileSync(target, 'utf-8').trim().split('\n')
  expect(lines).toHaveLength(auditTotal() + 1)

  const [oldest] = query<{ timestamp: string }>(
    ctx.dbPath,
    `SELECT timestamp FROM audit_log WHERE id = 'seed-0'`
  )
  const at = new Date(oldest.timestamp)
  const two = (n: number): string => String(n).padStart(2, '0')
  const local = `${localDateString(at)} ${two(at.getHours())}:${two(at.getMinutes())}:${two(at.getSeconds())}`
  expect(lines[lines.length - 1]).toContain(`"${local}"`)
  expect(lines[lines.length - 1]).toContain('Broken blister packs')
})

/** Where receipts are sent could be changed without leaving a trace. */
test('printer changes are audited once, with what changed', async () => {
  const printerRows = (): { user_id: string | null; details: string }[] =>
    query(
      ctx.dbPath,
      `SELECT user_id, details FROM audit_log
       WHERE action = 'SETTINGS_UPDATED' AND entity_id = 'printer' ORDER BY timestamp`
    )
  const config = `{ type: 'epson', interface: 'tcp', ip: '10.6.6.6', port: 9100, width: 48 }`

  expect(await ipc(ctx.page, `window.electron.printer.saveConfig(${config})`)).toMatchObject({
    success: true
  })
  expect(printerRows()).toHaveLength(1)
  expect(printerRows()[0].user_id).toBeTruthy()
  expect(JSON.parse(printerRows()[0].details)).toMatchObject({
    from: { interface: 'usb' },
    to: { interface: 'tcp', ip: '10.6.6.6' },
    saved: true
  })

  // Saving the same thing again changes nothing, so it adds nothing.
  await ipc(ctx.page, `window.electron.printer.saveConfig(${config})`)
  expect(printerRows()).toHaveLength(1)

  // The wizard's Test points the till at a printer without saving it.
  await ipc(
    ctx.page,
    `window.electron.printer.initialize({ type: 'epson', interface: 'tcp', ip: '10.7.7.7', port: 9100 })`
  )
  expect(printerRows()).toHaveLength(2)
  expect(JSON.parse(printerRows()[1].details)).toMatchObject({
    from: { ip: '10.6.6.6' },
    to: { ip: '10.7.7.7' },
    saved: false
  })
})

test('the drawer says when no printer was ever set up, and only then', async () => {
  const drawer = (): Promise<unknown> => ipc(ctx.page, `window.electron.printer.openDrawer()`)

  expect(await drawer()).toEqual({
    success: false,
    notConfigured: true,
    error: expect.stringMatching(/no printer/i)
  })

  // Set up but not plugged in: a real fault, and reported as one.
  await ipc(
    ctx.page,
    `window.electron.printer.saveConfig({ type: 'epson', interface: 'usb', path: '1:1' })`
  )
  const unplugged = (await drawer()) as Record<string, unknown>
  expect(unplugged).toMatchObject({ success: false, error: expect.stringMatching(/plugged in/i) })
  expect(unplugged).not.toHaveProperty('notConfigured')
})
