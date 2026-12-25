import { DatabaseSync } from 'node:sqlite'
import { test, expect, type Locator, type Page } from '@playwright/test'
import { launchApp, type LaunchedApp } from './helpers/app'
import { bootToPos, completeSetup, login, startShift } from './helpers/flows'
import { scanBarcode } from './helpers/scanner'
import { query, seedProduct, seedUser } from './helpers/seed'
import { localDateOffset } from '../../src/shared/dates'

/**
 * The till is 1366x768 or 1024x768 Windows, so about 700px of page. Controls
 * were off the right edge of the cart, off the bottom of the PIN screen, or
 * under the update card and the toasts.
 */

const SIZES = [
  { width: 1366, height: 700 },
  { width: 1024, height: 700 }
]

const PRODUCTS = [
  'Amoxicillin and Clavulanic Acid Tablets 500mg',
  'Paracetamol Extra Strength Caplets 500mg',
  'Metformin Hydrochloride Prolonged Release 250mg',
  'Atorvastatin Calcium Film Coated Tablets 500mg'
]

let ctx: LaunchedApp
let page: Page

test.beforeEach(async () => {
  ctx = await launchApp()
  page = ctx.page
})

test.afterEach(async () => {
  await ctx?.close()
})

const button = (name: string | RegExp): Locator => page.getByRole('button', { name, exact: true })
const scanBox = (): Locator => page.getByPlaceholder(/Scan a barcode/i)

async function expectOnScreen(locator: Locator): Promise<void> {
  const view = page.viewportSize()!
  await expect(locator).toBeVisible()
  // Not clipped by a scrolling box either: a row behind a dialog's footer is
  // inside the window but cannot be read.
  await expect(locator).toBeInViewport({ ratio: 0.99 })
  // Polled: dialogs and toasts animate into place.
  await expect
    .poll(async () => {
      const box = (await locator.boundingBox())!
      return (
        box.x >= 0 &&
        box.y >= 0 &&
        box.x + box.width <= view.width + 0.5 &&
        box.y + box.height <= view.height + 0.5
      )
    })
    .toBe(true)
}

function seedAll(names: string[] = PRODUCTS, price = 1250): void {
  names.forEach((name, i) =>
    seedProduct(ctx.dbPath, {
      productId: `p${i}`,
      batchId: `b${i}`,
      barcode: `CODE-${i}`,
      name,
      unitPrice: price,
      quantity: 500
    })
  )
}

async function addByCode(code: string, name: string): Promise<void> {
  await scanBox().fill(code)
  await scanBox().press('Enter')
  await expect(button(`Remove ${name}`)).toBeVisible()
}

for (const size of SIZES) {
  test(`cart lines are whole and on screen at ${size.width}x${size.height}`, async () => {
    await bootToPos(page)
    seedAll()
    await page.setViewportSize(size)
    for (const [i, name] of PRODUCTS.entries()) await addByCode(`CODE-${i}`, name)

    const list = page.getByTestId('cart-lines')
    const listBox = (await list.boundingBox())!
    for (const name of PRODUCTS) {
      const line = page.getByTestId('cart-line').filter({ hasText: name })
      const parts = [
        line.getByText(name, { exact: true }),
        line.getByText(/1250\.00 each/),
        line.getByRole('button', { name: 'Decrease' }),
        line.getByRole('textbox', { name: `Quantity of ${name}` }),
        line.getByRole('button', { name: 'Increase' }),
        line.getByTestId('line-total'),
        line.getByRole('button', { name: `Remove ${name}` })
      ]
      for (const part of parts) await expectOnScreen(part)

      // The strength is at the end of the name, so none of it may be cut off.
      const cut = await parts[0].evaluate((el) => el.scrollWidth > el.clientWidth + 1)
      expect(cut, `${name} is truncated`).toBe(false)

      const remove = (await parts[6].boundingBox())!
      expect(remove.width).toBeGreaterThanOrEqual(48)
      expect(remove.height).toBeGreaterThanOrEqual(48)
      // All four lines at once, without scrolling the list.
      expect(remove.y).toBeGreaterThanOrEqual(listBox.y)
      expect(remove.y + remove.height).toBeLessThanOrEqual(listBox.y + listBox.height + 0.5)
    }
    await expectOnScreen(page.getByRole('button', { name: /^Pay / }))
  })
}

async function openPinScreen(): Promise<void> {
  await completeSetup(page)
  seedUser(ctx.dbPath, { id: 'u6', username: 'nimal', fullName: 'Nimal Six', pin: '482913' })
  await page.reload()
  await page.getByText('Nimal Six').click()
}

for (const size of [...SIZES, { width: 768, height: 700 }]) {
  test(`the whole PIN screen fits at ${size.width}x${size.height}`, async () => {
    await openPinScreen()
    await page.setViewportSize(size)
    for (const name of ['1', '0', 'Login', 'Back', 'Use Password']) {
      await expectOnScreen(button(name))
    }
  })
}

test('the PIN screen scrolls when the window is shorter still', async () => {
  await openPinScreen()
  await page.setViewportSize({ width: 1024, height: 420 })
  for (const name of ['1', 'Login', 'Back', 'Use Password']) {
    await button(name).scrollIntoViewIfNeeded()
    await expectOnScreen(button(name))
  }
})

test('a 6-digit PIN can be entered, and Login is an explicit press', async () => {
  await openPinScreen()
  for (const digit of '4829') await button(digit).click()
  // Four digits do not sign in by themselves.
  await expect(page.getByRole('status', { name: '4 of 6 digits entered' })).toBeVisible()
  for (const digit of '13') await button(digit).click()
  await expect(page.getByRole('status', { name: '6 of 6 digits entered' })).toBeVisible()
  await button('Login').click()
  await expect(page.getByText(/Opening Cash/i).first()).toBeVisible({ timeout: 20_000 })
})

test('the PIN pad ignores a barcode scan', async () => {
  await openPinScreen()
  const digits = (n: number): Locator =>
    page.getByRole('status', { name: `${n} of 6 digits entered` })

  await scanBarcode(page, '4791234567890')
  await expect(digits(0)).toBeVisible()

  // What was already keyed in by hand survives the scan, and nothing is sent.
  await page.keyboard.press('7')
  await page.waitForTimeout(300)
  await scanBarcode(page, '4791234567890')
  await expect(digits(1)).toBeVisible()

  // Enter at the end of a scan must not press the focused button either.
  await button('Back').focus()
  await page.waitForTimeout(300)
  await scanBarcode(page, '4791234567890')
  await expect(digits(1)).toBeVisible()
  await expect(page.getByRole('alert')).toHaveCount(0)
})

test('Start Shift can be left without opening a shift', async () => {
  await completeSetup(page)
  await login(page)
  await page.setViewportSize({ width: 1024, height: 700 })
  await expectOnScreen(button('Start Shift'))
  await expectOnScreen(button('Sign out'))
  await button('Sign out').click()
  await expect(page.getByText(/Select user to login/i)).toBeVisible()
  expect(query(ctx.dbPath, 'SELECT id FROM shifts')).toHaveLength(0)
})

const activeShifts = (): unknown[] =>
  query(ctx.dbPath, "SELECT id FROM shifts WHERE status = 'active'")

async function openEndShift(): Promise<Locator> {
  await button('End Shift').click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByText('Closing Cash Count')).toBeVisible()
  await expect(dialog.getByText('Calculating…')).toHaveCount(0)
  return dialog
}

test('End Shift shows no verdict until cash is counted', async () => {
  await bootToPos(page)
  await page.setViewportSize({ width: 1024, height: 700 })
  const dialog = await openEndShift()
  const verdict = dialog.getByTestId('cash-verdict')
  const prompt = dialog.getByTestId('count-prompt')

  await expect(verdict).toHaveCount(0)
  await expect(dialog.getByText(/^(Short|Over|Balanced)$/)).toHaveCount(0)
  // What the button would record is on screen before it can be pressed.
  await expect(prompt).toContainText('Rs. 5000.00 short')
  await expectOnScreen(prompt)
  await expectOnScreen(button('End Shift & Logout'))

  await page.waitForTimeout(300)
  await page.keyboard.press('Enter')
  await expect(verdict).toContainText('Short')
  await expectOnScreen(verdict)

  await page.waitForTimeout(300)
  await page.keyboard.press('5')
  await expect(verdict).toContainText('Short')
  await expect(prompt).toHaveCount(0)
  for (const digit of '000') {
    await page.waitForTimeout(100)
    await page.keyboard.press(digit)
  }
  await expect(verdict).toContainText('Balanced')
})

test('End Shift says when the expected cash cannot be worked out', async () => {
  await bootToPos(page)
  await ctx.app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler('shift:compute-expected-cash')
    ipcMain.handle('shift:compute-expected-cash', () => {
      throw new Error('database is locked')
    })
  })
  await button('End Shift').click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByText(/expected cash could not be worked out/i)).toBeVisible()
  await button('5').click()
  await expect(dialog.getByTestId('cash-verdict')).toHaveCount(0)
  await expect(dialog.getByText(/^(Short|Over|Balanced)$/)).toHaveCount(0)

  // The drawer can still be counted and the shift closed.
  await button('End Shift & Logout').click()
  await expect.poll(() => activeShifts().length, { timeout: 10_000 }).toBe(0)
})

test('End Shift names a sale on hold and asks before losing it', async () => {
  await bootToPos(page)
  seedAll(['Paracetamol 500mg'], 47)
  await addByCode('CODE-0', 'Paracetamol 500mg')
  await button('Increase').click()
  await button('Hold').click()

  const dialog = await openEndShift()
  const warning = 'A sale on hold will be lost: 2 items, Rs. 94.00'
  await expect(dialog.getByText(warning)).toBeVisible()

  await button('End Shift & Logout').click()
  const confirm = page.getByRole('alertdialog')
  await expect(confirm).toContainText(warning)
  await confirm.getByRole('button', { name: 'Cancel' }).click()
  expect(activeShifts()).toHaveLength(1)

  // The keyboard path asks too, and a third Enter is Cancel, not yes.
  for (let i = 0; i < 2; i++) {
    await page.waitForTimeout(300)
    await page.keyboard.press('Enter')
  }
  await expect(confirm).toBeVisible()
  await page.waitForTimeout(300)
  await page.keyboard.press('Enter')
  await expect(confirm).toHaveCount(0)
  expect(activeShifts()).toHaveLength(1)

  await button('End Shift & Logout').click()
  await confirm.getByRole('button', { name: 'Discard and end shift' }).click()
  await expect.poll(() => activeShifts().length, { timeout: 10_000 }).toBe(0)
})

test('End Shift names an unpaid cart and asks before losing it', async () => {
  await bootToPos(page)
  seedAll(['Paracetamol 500mg'], 47)
  await addByCode('CODE-0', 'Paracetamol 500mg')

  const dialog = await openEndShift()
  await expect(dialog.getByText('The unpaid cart will be lost: 1 item, Rs. 47.00')).toBeVisible()
  await button('End Shift & Logout').click()
  await expect(page.getByRole('alertdialog')).toBeVisible()
  expect(activeShifts()).toHaveLength(1)
})

async function sendUpdate(event: string, data?: unknown): Promise<void> {
  const window = await ctx.app.browserWindow(page)
  await window.evaluate((win, status) => win.webContents.send('update-status', status), {
    event,
    data
  })
}

test('an update sits in the header, can be put off, and keeps the install confirmation', async () => {
  await bootToPos(page)
  await page.setViewportSize({ width: 1024, height: 700 })

  // A failed automatic check is not news.
  await sendUpdate('update-error', { message: 'no network' })
  await page.waitForTimeout(500)
  await expect(page.getByRole('button', { name: /update/i })).toHaveCount(0)

  await sendUpdate('update-downloaded')
  const badge = page.locator('header').getByRole('button', { name: 'Update ready' })
  await expectOnScreen(badge)
  await expectOnScreen(button('End Shift'))
  await expect(page.getByRole('dialog')).toHaveCount(0)

  await badge.click()
  await button('Install & Restart').click()
  const confirm = page.getByRole('alertdialog')
  await expect(confirm).toContainText('Restart now to install the update?')
  await confirm.getByRole('button', { name: 'Cancel' }).click()

  await button('Later').click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(badge).toHaveCount(0)
  await sendUpdate('update-available')
  await sendUpdate('update-downloaded')
  await page.waitForTimeout(500)
  await expect(badge).toHaveCount(0)
})

test('End Shift stays on screen beside a backup warning and an update', async () => {
  await bootToPos(page)
  const db = new DatabaseSync(ctx.dbPath)
  db.exec(
    "INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('last_backup_error', 'disk full', datetime('now'))"
  )
  db.close()
  await page.reload()
  await page.setViewportSize({ width: 1024, height: 700 })
  await expect(page.getByText('Backup failed')).toBeVisible()
  await sendUpdate('update-downloaded')
  await expectOnScreen(page.locator('header').getByRole('button', { name: 'Update ready' }))
  await expectOnScreen(page.locator('header').getByRole('button', { name: 'Settings' }))
  await expectOnScreen(button('End Shift'))
  await expectOnScreen(page.getByText(/^Shift since/))
})

test('the product list shows its buttons at 1024', async () => {
  await bootToPos(page)
  seedAll()
  await page.setViewportSize({ width: 1024, height: 700 })
  await page.locator('aside').getByRole('button', { name: 'Inventory' }).click()
  const row = page.getByRole('row').nth(1)
  await expectOnScreen(row.getByRole('button', { name: 'Edit product' }))
  await expectOnScreen(row.getByRole('button', { name: 'Delete product' }))
  // On screen is not enough: the table scrolls inside a box of its own.
  const cut = await row.getByRole('button', { name: 'Delete product' }).evaluate((el) => {
    const right = el.getBoundingClientRect().right
    for (let box = el.parentElement; box; box = box.parentElement) {
      if (getComputedStyle(box).overflowX !== 'visible') {
        if (right > box.getBoundingClientRect().right + 0.5) return true
      }
    }
    return false
  })
  expect(cut).toBe(false)
})

test('a cashier only sees a quiet note about an update', async () => {
  await openPinScreen()
  for (const digit of '482913') await button(digit).click()
  await button('Login').click()
  await expect(page.getByText(/Opening Cash/i).first()).toBeVisible({ timeout: 20_000 })
  await startShift(page)
  await page.setViewportSize({ width: 1024, height: 700 })

  await sendUpdate('update-downloaded')
  const note = page.locator('header').getByText('Update ready, ask an admin')
  await expectOnScreen(note)
  await expectOnScreen(button('End Shift'))
  await expect(page.getByRole('button', { name: /update/i })).toHaveCount(0)
})

/** Every visible, enabled or not, button and field that a toast lies over. */
async function coveredByToast(): Promise<string[]> {
  const toast = page.locator('[data-sonner-toast]').first()
  await expect(toast).toBeVisible()
  await page.waitForTimeout(600)
  return page.evaluate(() => {
    const toasts = [...document.querySelectorAll('[data-sonner-toast]')].map((t) =>
      t.getBoundingClientRect()
    )
    const dialog = document.querySelector('[role="dialog"]')
    const controls = (dialog ?? document).querySelectorAll('button, input, [role="combobox"]')
    return [...controls]
      .filter((el) => !el.closest('[data-sonner-toaster]'))
      .filter((el) => {
        const r = el.getBoundingClientRect()
        return (
          r.width > 0 &&
          toasts.some(
            (t) => t.left < r.right && t.right > r.left && t.top < r.bottom && t.bottom > r.top
          )
        )
      })
      .map((el) => el.getAttribute('aria-label') || el.textContent || el.tagName)
  })
}

for (const size of SIZES) {
  test(`toasts cover no control at ${size.width}x${size.height}`, async () => {
    await bootToPos(page)
    seedProduct(ctx.dbPath, { productId: 'p0', batchId: 'b0', barcode: 'CODE-0', quantity: 1 })
    await page.setViewportSize(size)
    await addByCode('CODE-0', 'Paracetamol 500mg')
    const warn = async (): Promise<void> => {
      await scanBox().fill('CODE-0')
      await scanBox().press('Enter')
    }
    await warn()
    expect(await coveredByToast()).toEqual([])

    await page.getByRole('button', { name: /^Pay / }).click()
    await expect(button('Complete Sale')).toBeVisible()
    await expect(page.locator('[data-sonner-toast]')).toHaveCount(1)
    expect(await coveredByToast()).toEqual([])
  })
}

test('stock on its expiry day reads "Expires today", not "Expired"', async () => {
  await bootToPos(page)
  seedAll(['Paracetamol 500mg'], 47)
  const db = new DatabaseSync(ctx.dbPath)
  db.prepare('UPDATE stock_batches SET expiry_date = ?').run(localDateOffset(0))
  db.close()

  await scanBox().pressSequentially('Para', { delay: 90 })
  await expect(page.getByRole('option').getByText('Expires today')).toBeVisible()
  await scanBox().fill('')
  await addByCode('CODE-0', 'Paracetamol 500mg')
  await expect(page.getByTestId('cart-line').getByText('Expires today')).toBeVisible()
  await expect(page.getByText('Expired')).toHaveCount(0)
})

test('every sidebar page is reachable at 600px high', async () => {
  await bootToPos(page)
  await page.setViewportSize({ width: 1024, height: 600 })
  const items = page.locator('aside button')
  await expect(items).toHaveCount(8)
  for (const item of await items.all()) await expectOnScreen(item)
})

test('the sales list shows its status column at 1024', async () => {
  await bootToPos(page)
  const long = 'Amoxicillin and Clavulanic Acid Tablets 500mg'
  seedAll([long], 47)
  await addByCode('CODE-0', long)
  await page.getByRole('button', { name: /^Pay / }).click()
  await button('Exact').click()
  await page.getByLabel('Phone', { exact: true }).fill('0771234567')
  await page.getByLabel(/^Name/).fill('Wijesinghe Arachchige Priyantha Kumara')
  await button('Complete Sale').click()
  await expect(page.getByText(/^Receipt - /)).toBeVisible({ timeout: 20_000 })
  await page.keyboard.press('Escape')

  await page.setViewportSize({ width: 1024, height: 700 })
  await page.locator('aside').getByRole('button', { name: 'Sales' }).click()
  await expectOnScreen(page.getByRole('row').nth(1).getByText('Completed'))
  await page.getByRole('row').nth(1).click()
  const sheet = page.getByRole('dialog')
  // The strength is at the end of the name.
  const item = sheet.getByRole('cell').getByText(long)
  expect(await item.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
  await expectOnScreen(sheet.getByRole('columnheader', { name: 'Total' }))
  await expectOnScreen(sheet.getByRole('button', { name: 'Void' }))
})

for (const size of SIZES) {
  test(`End Shift shows the shortage above the fold at ${size.width}x${size.height}`, async () => {
    // The fullest the dialog gets: a sale on hold and an unpaid cart.
    await bootToPos(page)
    seedAll(['Paracetamol 500mg'], 1250)
    await addByCode('CODE-0', 'Paracetamol 500mg')
    await button('Hold').click()
    await addByCode('CODE-0', 'Paracetamol 500mg')
    await page.setViewportSize(size)

    const dialog = await openEndShift()
    await expectOnScreen(dialog.getByTestId('count-prompt'))
    await page.waitForTimeout(300)
    await page.keyboard.press('Enter')
    await expectOnScreen(dialog.getByTestId('cash-verdict'))
    await expectOnScreen(dialog.getByText(/No count entered\. Press Enter again/))
  })
}

test('Quick items are called best sellers only once something has sold', async () => {
  await bootToPos(page)
  seedAll(['Paracetamol 500mg'], 47)
  await page.reload()
  await expect(page.getByRole('button', { name: /Paracetamol 500mg/ })).toBeVisible()
  await expect(page.getByText('Best sellers', { exact: true })).toHaveCount(0)

  await addByCode('CODE-0', 'Paracetamol 500mg')
  await page.getByRole('button', { name: /^Pay / }).click()
  await button('Exact').click()
  await button('Complete Sale').click()
  await expect(page.getByText('Best sellers', { exact: true })).toBeVisible({ timeout: 20_000 })
})
