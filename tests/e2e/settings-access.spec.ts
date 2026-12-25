import { test, expect } from '@playwright/test'
import { DatabaseSync } from 'node:sqlite'
import { launchApp, ipc, ipcError, type LaunchedApp } from './helpers/app'
import { completeSetup, login, startShift } from './helpers/flows'
import { scanBarcode } from './helpers/scanner'
import { seedProduct } from './helpers/seed'

let ctx: LaunchedApp

/** Rows the main process keeps in `settings` that are nobody else's business. */
const SECRETS = {
  backup_recovery_key_protected: 'c2VjcmV0LWtleQ==',
  google_drive_token_protected: 'c2VjcmV0LXRva2Vu',
  google_drive_token: 'ya29.plaintext',
  something_added_later: 'unknown'
}

function putSettings(rows: Record<string, string>): void {
  const db = new DatabaseSync(ctx.dbPath)
  try {
    for (const [key, value] of Object.entries(rows)) {
      db.prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now'))
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`
      ).run(key, value)
    }
  } finally {
    db.close()
  }
}

test.beforeEach(async () => {
  ctx = await launchApp()
  await completeSetup(ctx.page)
  putSettings({ ...SECRETS, vat_rate: '18', display_port: 'COM7' })
})

test.afterEach(async () => {
  await ctx?.close()
})

/**
 * `settings:get` and `settings:getAll` answered anyone, signed in or not, with
 * every row of the table: the protected backup key and the Drive token included.
 */
test.describe('settings over IPC', () => {
  test('before sign-in, only what the till loads at start-up is readable', async () => {
    const all = (await ipc(ctx.page, 'window.electron.getAllSettings()')) as Record<string, string>
    expect(all).toMatchObject({ business_name: 'E2E Test Pharmacy', vat_rate: '18' })
    for (const key of [...Object.keys(SECRETS), 'display_port', 'display_baud_rate']) {
      expect(all).not.toHaveProperty(key)
      expect(ipcError(await ipc(ctx.page, `window.electron.getSetting('${key}')`))).toMatch(
        /Not signed in/
      )
    }
    expect(await ipc(ctx.page, `window.electron.getSetting('business_name')`)).toBe(
      'E2E Test Pharmacy'
    )
  })

  test('signed in, the hardware settings are readable but secrets never are', async () => {
    await login(ctx.page)
    const all = (await ipc(ctx.page, 'window.electron.getAllSettings()')) as Record<string, string>
    expect(all).toMatchObject({ vat_rate: '18', display_port: 'COM7' })
    expect(await ipc(ctx.page, `window.electron.getSetting('display_port')`)).toBe('COM7')

    for (const key of Object.keys(SECRETS)) {
      expect(all).not.toHaveProperty(key)
      expect(ipcError(await ipc(ctx.page, `window.electron.getSetting('${key}')`))).toMatch(
        /cannot be read/
      )
    }
  })

  // The renderer loads settings once, before anyone signs in, and not again. Any
  // setting the till calculates with has to be in that first answer.
  test('the till charges the configured VAT straight after sign-in', async () => {
    seedProduct(ctx.dbPath, { unitPrice: 118 })
    await ctx.page.reload()
    await expect(ctx.page.getByText(/Select user to login/i)).toBeVisible({ timeout: 20_000 })
    await login(ctx.page)
    await startShift(ctx.page)

    await scanBarcode(ctx.page, 'PARA500')
    const vatLine = ctx.page.getByText('incl. VAT (18%)').locator('..')
    await expect(vatLine).toContainText('18.00')
  })
})
