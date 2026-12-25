import { test, expect, type Page } from '@playwright/test'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { ipc, ipcError, launchApp, type LaunchedApp } from './helpers/app'
import {
  backupDir,
  backupNames,
  execOn,
  exited,
  extractBackup,
  launchStubbed,
  snapshotOf,
  startExpectingFailure,
  stubEntries,
  writeOldStyleBackup,
  writePlainBackup
} from './helpers/backup'
import { bootToPos, completeSetup, login, ADMIN } from './helpers/flows'
import { query, seedProduct, seedUser } from './helpers/seed'

let ctx: LaunchedApp
let work: string

const OLD_NAME = 'E2E Test Pharmacy'
const FOREIGN_KEY = 'ABCDE-FGHJK-MNPQR-STVWX-YZ234-56789'

test.beforeEach(() => {
  work = fs.mkdtempSync(path.join(os.tmpdir(), 'pharmapos-e2e-work-'))
})

test.afterEach(async () => {
  await ctx?.close()
  fs.rmSync(work, { recursive: true, force: true })
})

const businessName = (dbPath: string): string =>
  query<{ value: string }>(dbPath, "SELECT value FROM settings WHERE key = 'business_name'")[0]
    .value

const productCount = (dbPath: string): number =>
  query<{ n: number }>(dbPath, 'SELECT COUNT(*) AS n FROM products')[0].n

/** Rename the shop and add a product: data that no earlier backup holds. */
async function changeData(name = 'Changed After Backup'): Promise<void> {
  expect(await ipc(ctx.page, `window.electron.setSetting('business_name', '${name}')`)).toEqual({
    success: true
  })
  seedProduct(ctx.dbPath)
}

async function createBackup(): Promise<string> {
  const created = String(await ipc(ctx.page, `window.electron.backup.create('')`))
  expect(created).not.toMatch(/THREW/)
  return created
}

const recoveryKey = async (): Promise<string> =>
  ((await ipc(ctx.page, `window.electron.backup.recoveryKey('')`)) as { key: string }).key

const restore = (file: string, key = ''): Promise<unknown> =>
  ipc(
    ctx.page,
    `window.electron.backup.restore('', ${JSON.stringify(file)}, ${JSON.stringify(key)})`
  )

/** What the renderer does once a restore has succeeded. */
async function finishRestore(): Promise<void> {
  await ctx.page.evaluate(() => window.electron.ipcRenderer.send('app:relaunch')).catch(() => {})
  await exited(ctx)
}

async function openBackupTab(page: Page): Promise<void> {
  await page.locator('aside').getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('tab', { name: 'Backup' }).click()
  await expect(page.getByRole('button', { name: 'Create Backup Now' })).toBeVisible()
}

/** Nothing unencrypted may be left behind, whatever happened. */
function expectNoPlaintext(): void {
  const work = path.join(ctx.userDataDir, 'temp-restore')
  expect(fs.existsSync(work) ? fs.readdirSync(work) : []).toEqual([])
  expect(backupNames(ctx).filter((name) => !name.endsWith('.encrypted'))).toEqual([])
}

test.describe('restoring a backup', () => {
  test('through Settings brings the old data back after the restart', async () => {
    ctx = await launchStubbed()
    await bootToPos(ctx.page)
    const key = await recoveryKey()

    await openBackupTab(ctx.page)
    await ctx.page.getByRole('button', { name: 'Create Backup Now' }).click()
    await expect(ctx.page.getByText('Encrypted backup created')).toBeVisible({ timeout: 20_000 })

    await changeData()

    // Newest first, so the first Restore button is the backup just made.
    await ctx.page.getByRole('button', { name: 'Restore', exact: true }).first().click()
    await ctx.page.getByRole('button', { name: 'Restore & Restart' }).click()
    await exited(ctx)

    expect(stubEntries(ctx.userDataDir)).toContainEqual({ relaunch: true })
    expect(businessName(ctx.dbPath)).toBe(OLD_NAME)
    expect(productCount(ctx.dbPath)).toBe(0)
    expect(
      query(ctx.dbPath, "SELECT id FROM audit_log WHERE action = 'BACKUP_RESTORED'")
    ).toHaveLength(1)
    expectNoPlaintext()

    // Undoable: the replaced data is an encrypted backup like the others.
    const undo = backupNames(ctx).filter((name) => name.includes('pre-restore'))
    expect(undo).toHaveLength(1)
    const undone = extractBackup(path.join(backupDir(ctx), undo[0]), key, path.join(work, 'u.db'))
    expect(businessName(undone)).toBe('Changed After Backup')
    expect(productCount(undone)).toBe(1)

    // The previous file stays until the restored one has been seen to start.
    expect(fs.existsSync(`${ctx.dbPath}.bak`)).toBe(true)
    // As left behind by a power cut in the middle of a restore and of a backup.
    fs.mkdirSync(path.join(ctx.userDataDir, 'temp-restore'), { recursive: true })
    fs.writeFileSync(path.join(ctx.userDataDir, 'temp-restore', 'database.db'), 'plaintext')
    fs.writeFileSync(path.join(backupDir(ctx), 'pharmapos-backup-x.snapshot'), 'plaintext')

    ctx = await launchStubbed({ userDataDir: ctx.userDataDir })
    await login(ctx.page)
    expect(fs.existsSync(`${ctx.dbPath}.bak`)).toBe(false)
    expectNoPlaintext()
    expect(await ipc(ctx.page, `window.electron.getSetting('business_name')`)).toBe(OLD_NAME)
    expect(await recoveryKey()).toBe(key)
    await createBackup()
  })

  test('works for the backups already in the field, with their broken metadata', async () => {
    ctx = await launchStubbed()
    await completeSetup(ctx.page)
    await login(ctx.page)
    const old = path.join(backupDir(ctx), 'pharmapos-backup-2026-01-02T03-04-05-000Z.encrypted')
    await writeOldStyleBackup(
      snapshotOf(ctx.dbPath, path.join(work, 'old.db')),
      await recoveryKey(),
      old
    )
    await changeData()

    expect(await restore(old)).toEqual({ timestamp: '2026-01-02T03:04:05.000Z' })
    await finishRestore()
    expect(businessName(ctx.dbPath)).toBe(OLD_NAME)
    expect(productCount(ctx.dbPath)).toBe(0)
  })

  test('works when the live database is damaged', async () => {
    ctx = await launchStubbed()
    await completeSetup(ctx.page)
    await login(ctx.page)
    const good = await createBackup()

    // Far enough into the file that the app has neither read nor cached it.
    execOn(
      ctx.dbPath,
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 20000)
       INSERT INTO settings (key, value, updated_at)
         SELECT 'filler_' || i, hex(randomblob(60)), datetime('now') FROM n;
       PRAGMA wal_checkpoint(TRUNCATE);`
    )
    const size = fs.statSync(ctx.dbPath).size
    const fd = fs.openSync(ctx.dbPath, 'r+')
    fs.writeSync(fd, Buffer.alloc(200_000, 0xff), 0, 200_000, size - 400_000)
    fs.closeSync(fd)
    expect(ipcError(await ipc(ctx.page, `window.electron.backup.create('')`))).toMatch(/malformed/)

    expect(ipcError(await restore(good))).toMatch(/unexpected success/)
    await finishRestore()
    expect(businessName(ctx.dbPath)).toBe(OLD_NAME)
    expect(query(ctx.dbPath, "SELECT key FROM settings WHERE key LIKE 'filler_%'")).toEqual([])

    // The damaged file is kept for whoever has to look at it.
    const [kept] = fs.readdirSync(path.join(ctx.userDataDir, 'damaged-database'))
    const copy = path.join(ctx.userDataDir, 'damaged-database', kept, 'test.db')
    expect(fs.statSync(copy).size).toBe(size)
    expectNoPlaintext()
  })

  test('refuses a backup from a newer version and leaves the data alone', async () => {
    ctx = await launchStubbed()
    await completeSetup(ctx.page)
    await login(ctx.page)
    const newer = path.join(backupDir(ctx), 'pharmapos-backup-newer.encrypted')
    await writeOldStyleBackup(
      snapshotOf(ctx.dbPath, path.join(work, 'newer.db'), 'PRAGMA user_version = 999'),
      await recoveryKey(),
      newer
    )
    const before = backupNames(ctx).length

    expect(ipcError(await restore(newer))).toMatch(/newer version of PharmaPOS/)
    expect(backupNames(ctx)).toHaveLength(before)
    expectNoPlaintext()
    // Still running on its own data.
    await changeData('Still Working')
    expect(businessName(ctx.dbPath)).toBe('Still Working')
  })

  test('from another computer takes the typed key and keeps using it', async () => {
    ctx = await launchStubbed()
    await completeSetup(ctx.page)
    await login(ctx.page)
    const ownKey = await recoveryKey()
    const foreign = path.join(backupDir(ctx), 'pharmapos-backup-foreign.encrypted')
    await writeOldStyleBackup(
      snapshotOf(
        ctx.dbPath,
        path.join(work, 'foreign.db'),
        `UPDATE settings SET value = 'The Other Shop' WHERE key = 'business_name';
         UPDATE settings SET value = 'bm90IG91cnM=' WHERE key = 'backup_recovery_key_protected';`
      ),
      FOREIGN_KEY,
      foreign
    )

    expect(ipcError(await restore(foreign))).toMatch(/another machine/)
    expect(ipcError(await restore(foreign, 'WRONG-KEY'))).toMatch(/does not match/)
    // As people type it: lower case, no dashes.
    const typed = FOREIGN_KEY.toLowerCase().replace(/-/g, '')
    expect(ipcError(await restore(foreign, typed))).toMatch(/unexpected success/)
    await finishRestore()

    ctx = await launchStubbed({ userDataDir: ctx.userDataDir })
    await login(ctx.page)
    expect(await ipc(ctx.page, `window.electron.getSetting('business_name')`)).toBe(
      'The Other Shop'
    )
    expect(await recoveryKey()).toBe(FOREIGN_KEY)
    const made = await createBackup()
    expect(businessName(extractBackup(made, FOREIGN_KEY, path.join(work, 'm.db')))).toBe(
      'The Other Shop'
    )

    // This computer's earlier backups still open without typing anything.
    const undo = backupNames(ctx).find((name) => name.includes('pre-restore'))!
    extractBackup(path.join(backupDir(ctx), undo), ownKey, path.join(work, 'own.db'))
    expect(ipcError(await restore(path.join(backupDir(ctx), undo)))).toMatch(/unexpected success/)
    await finishRestore()
    expect(businessName(ctx.dbPath)).toBe(OLD_NAME)
  })
})

test('an unreadable stored key is replaced, and the admin is told to write the new one down', async () => {
  ctx = await launchStubbed()
  await completeSetup(ctx.page)
  await login(ctx.page)
  const lost = await recoveryKey()
  await ctx.stop()
  fs.rmSync(path.join(ctx.userDataDir, 'backup-keys.json'))
  execOn(
    ctx.dbPath,
    "UPDATE settings SET value = 'bm90IG91cnM=' WHERE key = 'backup_recovery_key_protected'"
  )

  ctx = await launchStubbed({ userDataDir: ctx.userDataDir })
  await login(ctx.page)
  await ctx.page.getByRole('button', { name: '5', exact: true }).first().click()
  await ctx.page.getByRole('button', { name: /Start Shift/i }).click()
  await openBackupTab(ctx.page)
  await ctx.page.getByRole('button', { name: 'Create Backup Now' }).click()
  await expect(ctx.page.getByText('Encrypted backup created')).toBeVisible({ timeout: 20_000 })
  await expect(ctx.page.getByText(/Write the new key down now/)).toBeVisible()

  await ctx.page.getByRole('button', { name: 'Show recovery key' }).click()
  await expect(ctx.page.getByRole('button', { name: 'Copy key' })).toBeVisible()
  const key = await recoveryKey()
  expect(key).toMatch(/^[A-Z2-9]{5}(-[A-Z2-9]{5}){5}$/)
  expect(key).not.toBe(lost)
  await expect(ctx.page.getByText(key)).toBeVisible()
  // Told once; the reminder does not outlive that.
  expect(await ipc(ctx.page, `window.electron.backup.schedulerStatus('')`)).toMatchObject({
    recoveryKeyReplaced: false
  })
})

/** Answer the next native open dialogs with `target`, or cancel them. */
const pick = (target: string | null): Promise<void> =>
  ctx.app.evaluate(({ dialog }, chosen) => {
    dialog.showOpenDialog = (async () => ({
      canceled: chosen === null,
      filePaths: chosen === null ? [] : [chosen]
    })) as typeof dialog.showOpenDialog
  }, target)

test('an old unencrypted backup restores, but never leaves the till unencrypted', async () => {
  ctx = await launchStubbed()
  await completeSetup(ctx.page)
  await login(ctx.page)
  const plain = path.join(backupDir(ctx), 'pharmapos-backup-2025-01-02.zip')
  await writePlainBackup(snapshotOf(ctx.dbPath, path.join(work, 'plain.db')), plain)
  await changeData()

  const usb = path.join(work, 'usb')
  fs.mkdirSync(usb)
  await pick(usb)
  await ipc(ctx.page, `window.electron.backup.copyToFolder(${JSON.stringify(plain)})`)
  expect(fs.readdirSync(usb)).toEqual(['pharmapos-backup-2025-01-02.encrypted'])
  const copy = path.join(usb, 'pharmapos-backup-2025-01-02.encrypted')
  expect(businessName(extractBackup(copy, await recoveryKey(), path.join(work, 'c.db')))).toBe(
    OLD_NAME
  )

  expect(ipcError(await restore(plain))).toMatch(/unexpected success/)
  await finishRestore()
  expect(businessName(ctx.dbPath)).toBe(OLD_NAME)
})

test('a backup can be copied to a USB drive and restored from there', async () => {
  ctx = await launchStubbed()
  await bootToPos(ctx.page)
  const usb = path.join(work, 'usb')
  fs.mkdirSync(usb)

  await openBackupTab(ctx.page)
  await ctx.page.getByRole('button', { name: 'Create Backup Now' }).click()
  await expect(ctx.page.getByText('Encrypted backup created')).toBeVisible({ timeout: 20_000 })

  const copyButton = ctx.page.getByRole('button', { name: 'Copy to USB / folder…' }).first()
  await pick(null)
  await copyButton.click()
  await expect(copyButton).toBeEnabled()
  expect(fs.readdirSync(usb)).toEqual([])

  await pick(usb)
  await copyButton.click()
  await expect(ctx.page.getByText(/Backup copied/)).toBeVisible()
  const [name] = fs.readdirSync(usb)
  expect(fs.readFileSync(path.join(usb, name))).toEqual(
    fs.readFileSync(path.join(backupDir(ctx), name))
  )

  await pick(backupDir(ctx))
  await copyButton.click()
  await expect(ctx.page.getByText(/already in that folder/)).toBeVisible()

  await changeData()
  const onUsb = path.join(usb, 'shop backup (1).encrypted')
  fs.renameSync(path.join(usb, name), onUsb)

  // A path the operator did not pick in the dialog is refused, wherever it is.
  expect(ipcError(await restore(onUsb))).toMatch(/outside the backup directory/)

  const notABackup = path.join(work, 'notes.txt')
  fs.writeFileSync(notABackup, 'hello')
  await pick(notABackup)
  await ctx.page.getByRole('button', { name: 'Restore from file…' }).click()
  await expect(ctx.page.getByText(/Choose a PharmaPOS backup file/)).toBeVisible()

  await pick(onUsb)
  await ctx.page.getByRole('button', { name: 'Restore from file…' }).click()
  await expect(ctx.page.getByRole('dialog').getByText('shop backup (1).encrypted')).toBeVisible()
  await ctx.page.getByRole('button', { name: 'Restore & Restart' }).click()
  await exited(ctx)
  expect(businessName(ctx.dbPath)).toBe(OLD_NAME)
  expect(fs.existsSync(onUsb)).toBe(true)
})

test.describe('when the app cannot start', () => {
  test.beforeEach(async () => {
    ctx = await launchStubbed()
    await completeSetup(ctx.page)
    await login(ctx.page)
    await createBackup()
    await ctx.stop()
  })

  test('a damaged database gets a dialog that restores the latest backup', async () => {
    fs.writeFileSync(ctx.dbPath, Buffer.alloc(50_000, 'garbage '))

    const { code, entries } = await startExpectingFailure(ctx.userDataDir, [
      'Restore latest backup'
    ])
    expect(code).toBe(0)
    expect(entries[0].dialog?.message).toBe('PharmaPOS cannot open its database')
    expect(entries[0].dialog?.buttons).toEqual([
      'Restore latest backup',
      'Open data folder',
      'Quit'
    ])
    expect(entries).toContainEqual({ relaunch: true })
    const [kept] = fs.readdirSync(path.join(ctx.userDataDir, 'damaged-database'))
    expect(
      fs.readFileSync(path.join(ctx.userDataDir, 'damaged-database', kept, 'test.db'), 'latin1')
    ).toMatch(/^garbage /)

    ctx = await launchStubbed({ userDataDir: ctx.userDataDir })
    await login(ctx.page)
    expect(await ipc(ctx.page, `window.electron.getSetting('business_name')`)).toBe(OLD_NAME)
  })

  test('an empty or missing database is damage, not a new shop', async () => {
    fs.writeFileSync(ctx.dbPath, '')
    const empty = await startExpectingFailure(ctx.userDataDir, ['Quit'])
    expect(empty.code).toBe(0)
    expect(empty.entries).toHaveLength(1)
    expect(empty.entries[0].dialog?.buttons).toContain('Restore latest backup')
    expect(fs.statSync(ctx.dbPath).size).toBe(0)

    fs.rmSync(ctx.dbPath)
    const missing = await startExpectingFailure(ctx.userDataDir, ['Quit'])
    expect(missing.entries[0].dialog?.buttons).toContain('Restore latest backup')
    expect(fs.existsSync(ctx.dbPath)).toBe(false)

    const restored = await startExpectingFailure(ctx.userDataDir, ['Restore latest backup'])
    expect(restored.entries).toContainEqual({ relaunch: true })
    expect(businessName(ctx.dbPath)).toBe(OLD_NAME)
  })

  test('only offers a restore when one can help', async () => {
    // No backup left to restore.
    const good = fs.readFileSync(ctx.dbPath)
    fs.rmSync(backupDir(ctx), { recursive: true })
    fs.writeFileSync(ctx.dbPath, 'garbage '.repeat(1000))
    const none = await startExpectingFailure(ctx.userDataDir, ['Open data folder'])
    expect(none.code).toBe(0)
    expect(none.entries[0].dialog?.buttons).toEqual(['Open data folder', 'Quit'])
    expect(none.entries[1]).toEqual({ openPath: expect.stringContaining('pharmapos-e2e-') })

    // The data is fine; the app is too old for it.
    fs.writeFileSync(ctx.dbPath, good)
    execOn(ctx.dbPath, 'PRAGMA user_version = 999')
    const newer = await startExpectingFailure(ctx.userDataDir, ['Quit'])
    expect(newer.entries[0].dialog?.message).toBe('This version of PharmaPOS is too old')
    expect(newer.entries[0].dialog?.buttons).toEqual(['Open data folder', 'Quit'])
    expect(query<{ user_version: number }>(ctx.dbPath, 'PRAGMA user_version')).toEqual([
      { user_version: 999 }
    ])
  })

  test('a schema upgrade keeps a copy first, also when the upgrade fails', async () => {
    const copies = (): string[] => {
      const dir = path.join(ctx.userDataDir, 'before-upgrade')
      return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []
    }
    // Already current: nothing to upgrade, nothing copied.
    expect(copies()).toEqual([])

    execOn(ctx.dbPath, 'DROP INDEX idx_sales_created; PRAGMA user_version = 9;')
    ctx = await launchStubbed({ userDataDir: ctx.userDataDir })
    await expect(ctx.page.getByText(/Select user to login/i)).toBeVisible({ timeout: 30_000 })
    await ctx.stop()
    expect(copies()).toEqual([expect.stringMatching(/^pharmapos-v9-.+\.db$/)])
    const copy = path.join(ctx.userDataDir, 'before-upgrade', copies()[0])
    expect(query(copy, 'PRAGMA user_version')).toEqual([{ user_version: 9 }])
    expect(businessName(copy)).toBe(OLD_NAME)

    // Version 9 adds a column that is already there, so this upgrade fails, twice.
    execOn(ctx.dbPath, 'PRAGMA user_version = 8')
    for (let attempt = 0; attempt < 2; attempt++) {
      const failed = await startExpectingFailure(ctx.userDataDir, ['Quit'])
      expect(failed.entries[0].dialog?.message).toBe('PharmaPOS could not start')
      expect(failed.entries[0].dialog?.buttons).toEqual(['Open data folder', 'Quit'])
    }
    expect(copies()).toEqual([
      expect.stringMatching(/^pharmapos-v8-/),
      expect.stringMatching(/^pharmapos-v9-/)
    ])
  })
})

test('the header warns an admin and a manager, not a cashier', async () => {
  ctx = await launchApp()
  await completeSetup(ctx.page)
  const threeDaysAgo = new Date(Date.now() - 72 * 60 * 60 * 1000).toISOString()
  // Automatic backups off, or the catch-up would clear the warning.
  execOn(
    ctx.dbPath,
    `INSERT INTO settings (key, value, updated_at) VALUES ('backup_enabled', '0', '')
       ON CONFLICT(key) DO UPDATE SET value = '0';
     UPDATE settings SET value = '${threeDaysAgo}' WHERE key = 'last_backup_time';`
  )
  const warning = ctx.page.getByRole('status').filter({ hasText: /Backup/ })
  const startShiftAs = async (name: string, pin: string | null): Promise<void> => {
    if (pin) {
      await ctx.page.getByText(name).first().click()
      for (const digit of pin) {
        await ctx.page.getByRole('button', { name: digit, exact: true }).first().click()
      }
      await ctx.page.getByRole('button', { name: /^Login$/ }).click()
    } else {
      await login(ctx.page)
    }
    await ctx.page.getByRole('button', { name: '5', exact: true }).first().click()
    await ctx.page.getByRole('button', { name: /Start Shift/i }).click()
    await expect(ctx.page.getByPlaceholder(/Scan a barcode/i)).toBeVisible({ timeout: 20_000 })
  }

  await startShiftAs(ADMIN.fullName, null)
  await expect(warning).toHaveText('Backup overdue')
  await warning.getByRole('button', { name: 'Backup overdue' }).click()
  await expect(ctx.page.getByRole('button', { name: 'Create Backup Now' })).toBeVisible()
  await ctx.page.getByRole('button', { name: 'Dismiss backup warning' }).click()
  await expect(warning).toHaveCount(0)
  await ctx.page.locator('aside').getByRole('button', { name: 'POS' }).click()
  await expect(warning).toHaveCount(0)

  execOn(
    ctx.dbPath,
    "INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('last_backup_error', 'disk full', '')"
  )
  seedUser(ctx.dbPath, { id: 'm', username: 'm', fullName: 'Mala M', pin: '4321', role: 'manager' })
  seedUser(ctx.dbPath, { id: 'c', username: 'c', fullName: 'Chathu C', pin: '8765' })

  for (const [name, pin, warned] of [
    ['Mala M', '4321', true],
    ['Chathu C', '8765', false]
  ] as const) {
    await ipc(ctx.page, `window.electron.logout()`)
    await ctx.page.reload()
    await startShiftAs(name, pin)
    if (warned) {
      await expect(warning).toHaveText('Backup failed')
      // A manager cannot open Settings, so there is nothing to tap but Dismiss.
      await expect(warning.getByRole('button')).toHaveCount(1)
    } else {
      await ctx.page.waitForTimeout(1_000)
      await expect(warning).toHaveCount(0)
    }
  }
  expect(ctx.errors).toEqual([])
})

test.describe('a window that cannot answer', () => {
  const windowCount = (): Promise<number> =>
    ctx.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)
  const closeWindow = (): Promise<void> =>
    ctx.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close())

  test('is reloaded after a crash, and can still be closed if that fails', async () => {
    ctx = await launchApp()
    await completeSetup(ctx.page)
    const crash = (): Promise<void> =>
      ctx.app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0].webContents.forcefullyCrashRenderer()
      )
    const visibleText = (): Promise<string> =>
      ctx.app.evaluate(({ BrowserWindow }) => {
        const { webContents } = BrowserWindow.getAllWindows()[0]
        if (webContents.isCrashed()) return 'crashed'
        // A page asked in the moment it dies never answers, and one unanswered
        // question would hold up the poll for good. Windows takes longer to die.
        return Promise.race([
          webContents.executeJavaScript('document.body.innerText') as Promise<string>,
          new Promise<string>((resolve) => setTimeout(() => resolve('no answer'), 1_000))
        ])
      })

    await crash()
    await expect.poll(visibleText, { timeout: 20_000 }).toMatch(/Select user to login/i)

    await ctx.app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].webContents.reload = () => {}
    })
    await crash()
    await expect.poll(visibleText).toBe('crashed')
    // On Windows the last window takes the process with it.
    await closeWindow().catch(() => {})
    await expect.poll(() => windowCount().catch(() => 0)).toBe(0)
  })

  test('can be closed on the second try when it is frozen', async () => {
    ctx = await launchApp()
    await completeSetup(ctx.page)
    await ctx.app.evaluate(({ BrowserWindow }) => {
      void BrowserWindow.getAllWindows()[0].webContents.executeJavaScript('for (;;) {}')
    })
    await closeWindow()
    // A slow page is not closed on the first press: End Shift may still appear.
    await ctx.page.waitForTimeout(1_000)
    expect(await windowCount()).toBe(1)
    await expect
      .poll(
        async () => {
          await closeWindow().catch(() => {})
          return windowCount().catch(() => 0)
        },
        { timeout: 20_000, intervals: [1_000] }
      )
      .toBe(0)
  })
})

test('the installed app has no developer menu, and text fields still copy and paste', async () => {
  ctx = await launchStubbed({ env: { E2E_PACKAGED: '1' } })
  await expect(ctx.page.getByText('Welcome to PharmaPOS')).toBeVisible({ timeout: 30_000 })

  const labels = await ctx.app.evaluate(({ Menu }) => {
    const collect = (menu: Electron.Menu | null | undefined): string[] =>
      menu?.items.flatMap((item) => [item.role ?? item.label, ...collect(item.submenu)]) ?? []
    return collect(Menu.getApplicationMenu())
  })
  expect(labels.filter((label) => /reload|devtools|view/i.test(label))).toEqual([])
  if (process.platform !== 'darwin') expect(labels).toEqual([])

  const devTools = await ctx.app.evaluate(async ({ BrowserWindow }) => {
    const { webContents } = BrowserWindow.getAllWindows()[0]
    webContents.openDevTools()
    await new Promise((resolve) => setTimeout(resolve, 1_500))
    return webContents.isDevToolsOpened()
  })
  expect(devTools).toBe(false)

  const name = ctx.page.getByLabel(/Business Name/)
  await name.fill('Copy me')
  await name.press('ControlOrMeta+A')
  await name.press('ControlOrMeta+C')
  await name.press('End')
  await name.press('ControlOrMeta+V')
  await expect(name).toHaveValue('Copy meCopy me')
})
