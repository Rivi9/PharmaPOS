import { test, expect, type Locator, type Page } from '@playwright/test'
import { DatabaseSync } from 'node:sqlite'
import { launchApp, ipc, ipcError, type LaunchedApp } from './helpers/app'
import { bootToPos } from './helpers/flows'
import { scanBarcode } from './helpers/scanner'
import { seedProduct, query } from './helpers/seed'
import { localDateOffset, localDateString } from '../../src/shared/dates'

let ctx: LaunchedApp

test.beforeEach(async () => {
  ctx = await launchApp()
  await bootToPos(ctx.page)
})

test.afterEach(async () => {
  await ctx?.close()
})

function write(sql: string, ...params: (string | number | null)[]): void {
  const db = new DatabaseSync(ctx.dbPath)
  try {
    db.prepare(sql).run(...params)
  } finally {
    db.close()
  }
}

function addBatch(
  id: string,
  productId: string,
  b: { qty: number; price: number | null; expiry: string }
): void {
  const now = new Date().toISOString()
  write(
    `INSERT INTO stock_batches (id, product_id, batch_number, quantity, cost_price, selling_price,
                                expiry_date, received_date, created_at)
     VALUES (?, ?, ?, ?, 10, ?, ?, ?, ?)`,
    id,
    productId,
    id,
    b.qty,
    b.price,
    b.expiry,
    now,
    now
  )
}

const batchQty = (id: string): number =>
  query<{ quantity: number }>(ctx.dbPath, 'SELECT quantity FROM stock_batches WHERE id = ?', id)[0]
    .quantity
const salesCount = (): number => query(ctx.dbPath, 'SELECT id FROM sales').length

const dialog = (page: Page): Locator => page.getByRole('dialog', { name: 'Complete Sale' })
const method = (page: Page, name: 'Cash' | 'Card'): Locator =>
  dialog(page).getByRole('button', { name, exact: true })

/** Put one unit in the cart from the search box and open the payment dialog. */
async function ringUp(page: Page, barcode: string, name: string): Promise<void> {
  const box = page.getByPlaceholder(/Scan a barcode/i)
  await box.click()
  await scanBarcode(page, barcode)
  await expect(page.getByRole('button', { name: `Remove ${name}` })).toBeVisible()
  await page.getByRole('button', { name: /^Pay /i }).click()
  await expect(dialog(page)).toBeVisible()
}

async function expectBlank(page: Page): Promise<void> {
  await expect(method(page, 'Cash')).toHaveAttribute('aria-pressed', 'true')
  await expect(page.locator('#cash-received')).toHaveValue('')
  await expect(page.locator('#customer-phone')).toHaveValue('')
  await expect(page.locator('#customer-name')).toHaveValue('')
  await expect(page.getByTestId('customer-notice')).toHaveCount(0)
  await expect(page.getByText('Purchase History')).toHaveCount(0)
}

test.describe('payment dialog starts blank for every sale', () => {
  test('after Cancel, and after a card sale', async () => {
    const { page } = ctx
    const p = seedProduct(ctx.dbPath, { unitPrice: 100, quantity: 50 })
    // Someone on file with a purchase behind them.
    await ringUp(page, p.barcode, p.name)
    await page.locator('#customer-phone').fill('0771234567')
    await page.locator('#customer-name').fill('Nimal Perera')
    await page.locator('#cash-received').fill('100')
    await dialog(page).getByRole('button', { name: 'Complete Sale' }).click()
    await expect.poll(salesCount).toBe(1)
    await page.keyboard.press('Escape')

    await ringUp(page, p.barcode, p.name)
    await expectBlank(page)
    await page.locator('#customer-phone').fill('0771234567')
    await expect(page.getByText('Purchase History')).toBeVisible()
    await page.locator('#cash-received').fill('500')
    await dialog(page).getByRole('button', { name: 'Cancel' }).click()
    await expect(dialog(page)).toHaveCount(0)

    await page.getByRole('button', { name: /^Pay /i }).click()
    await expectBlank(page)

    // Card, paid: the next customer must not start on Card.
    await method(page, 'Card').click()
    await dialog(page).getByRole('button', { name: 'Complete Sale' }).click()
    await expect.poll(salesCount).toBe(2)
    await page.keyboard.press('Escape')
    await ringUp(page, p.barcode, p.name)
    await expectBlank(page)
    expect(ctx.errors).toEqual([])
  })

  test('a name filled in from a phone number goes when the number changes', async () => {
    const { page } = ctx
    const p = seedProduct(ctx.dbPath, { unitPrice: 100, quantity: 50 })
    await ipc(
      page,
      `window.electron.customers.create('x', { name: 'Nimal Perera', phone: '0771234567' })`
    )
    await ringUp(page, p.barcode, p.name)
    const phone = page.locator('#customer-phone')
    const name = page.locator('#customer-name')

    await phone.fill('0771234567')
    await expect(name).toHaveValue('Nimal Perera')
    // One digit wrong: a different, new customer, who is not Nimal.
    await phone.fill('0771234568')
    await expect(name).toHaveValue('')
    await expect(page.getByText('New customer — will be saved')).toBeVisible()

    // What the cashier typed is theirs, and stays.
    await name.fill('Kamala Silva')
    await phone.fill('0771234569')
    await expect(page.getByText('Saved as Kamala Silva')).toBeVisible()
    await expect(name).toHaveValue('Kamala Silva')
  })
})

test.describe('cash tender', () => {
  test('a barcode-sized amount is refused; a big note is not', async () => {
    const { page } = ctx
    const p = seedProduct(ctx.dbPath, { unitPrice: 20, quantity: 50 })
    await ringUp(page, p.barcode, p.name)

    // Typed, not scanned: the till may stop a scan before it gets here.
    await page.locator('#cash-received').fill('8901234567890')
    await dialog(page).getByRole('button', { name: 'Complete Sale' }).click()
    await expect(dialog(page).getByRole('alert')).toContainText(/far more than the total/)
    expect(salesCount()).toBe(0)

    await page.locator('#cash-received').fill('5000')
    await expect(dialog(page).getByRole('alert')).toHaveCount(0)
    await dialog(page).getByRole('button', { name: 'Complete Sale' }).click()
    await expect.poll(salesCount).toBe(1)
    const [sale] = query<{ change_given: number }>(ctx.dbPath, 'SELECT change_given FROM sales')
    expect(sale.change_given).toBe(4980)
  })

  test('a shop with no printer is not told about a drawer after every sale', async () => {
    const { page } = ctx
    const p = seedProduct(ctx.dbPath, { unitPrice: 20, quantity: 50 })
    expect(await page.evaluate(() => window.electron.printer.openDrawer())).toMatchObject({
      success: false,
      notConfigured: true
    })
    await ringUp(page, p.barcode, p.name)
    await page.locator('#cash-received').fill('20')
    await dialog(page).getByRole('button', { name: 'Complete Sale' }).click()
    await expect.poll(salesCount).toBe(1)
    await page.waitForTimeout(700)
    await expect(page.getByText('The cash drawer did not open')).toHaveCount(0)
  })

  test('the cashier is told when the drawer does not open', async () => {
    const { page } = ctx
    const p = seedProduct(ctx.dbPath, { unitPrice: 20, quantity: 50 })
    // No printer is attached here, but do not depend on that.
    await ctx.app.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler('printer:open-drawer')
      ipcMain.handle('printer:open-drawer', () => ({ success: false, error: 'Printer is offline' }))
    })
    await ringUp(page, p.barcode, p.name)
    await page.locator('#cash-received').fill('20')
    await dialog(page).getByRole('button', { name: 'Complete Sale' }).click()
    await expect(page.getByText('The cash drawer did not open')).toBeVisible()
    await expect(page.getByText(/The sale is saved.*Printer is offline/)).toBeVisible()
    expect(salesCount()).toBe(1)
  })
})

test('customer fields are on screen without scrolling at 1366×700', async () => {
  const { page } = ctx
  const p = seedProduct(ctx.dbPath, { unitPrice: 20, quantity: 50 })
  await ctx.app.evaluate(({ BrowserWindow }) => {
    const [win] = BrowserWindow.getAllWindows()
    win.unmaximize()
    win.setContentSize(1366, 700)
  })
  await ringUp(page, p.barcode, p.name)
  for (const id of ['#customer-phone', '#customer-name']) {
    await expect(page.locator(id)).toBeInViewport({ ratio: 1 })
  }
  // And so is what they will do.
  await page.locator('#customer-phone').fill('0771234567')
  await expect(page.getByTestId('customer-notice')).toBeInViewport({ ratio: 1 })
})

test.describe('the price charged is the price of the batch dispensed', () => {
  test('an unpriced batch first in line sells at the product price', async () => {
    const { page } = ctx
    const p = seedProduct(ctx.dbPath, { unitPrice: 100, quantity: 0 })
    addBatch('A1', p.productId, { qty: 5, price: null, expiry: localDateOffset(100) })
    addBatch('A2', p.productId, { qty: 5, price: 150, expiry: localDateOffset(300) })

    await ringUp(page, p.barcode, p.name)
    await expect(dialog(page).getByText('Rs. 100.00').first()).toBeVisible()
    await page.locator('#cash-received').fill('100')
    await dialog(page).getByRole('button', { name: 'Complete Sale' }).click()
    await expect.poll(salesCount).toBe(1)
    expect(query(ctx.dbPath, 'SELECT total FROM sales')).toEqual([{ total: 100 }])
    expect([batchQty('A1'), batchQty('A2')]).toEqual([4, 5])

    // Search, barcode and quick items all quote the same.
    const prices = await page.evaluate(async (code) => {
      const byCode = await window.electron.getProductByBarcode(code)
      const [found] = await window.electron.searchProducts(code)
      const [quick] = await window.electron.getQuickItems()
      return [byCode, found, quick].map((r) => r.unit_price)
    }, p.barcode)
    expect(prices).toEqual([100, 100, 100])
  })

  test('expired leftovers do not mark good stock, and today is still sellable', async () => {
    const { page } = ctx
    const p = seedProduct(ctx.dbPath, { unitPrice: 100, quantity: 0 })
    addBatch('OLD', p.productId, { qty: 3, price: 80, expiry: localDateOffset(-40) })
    addBatch('GOOD', p.productId, { qty: 5, price: 110, expiry: localDateOffset(12) })
    const byBarcode = (): Promise<unknown> =>
      ipc(page, `window.electron.getProductByBarcode('${p.barcode}')`)
    expect(await byBarcode()).toMatchObject({
      nearest_expiry: localDateOffset(12),
      total_stock: 5,
      unit_price: 110
    })
    await page.getByPlaceholder(/Scan a barcode/i).click()
    await scanBarcode(page, p.barcode)
    await expect(page.getByText(`${p.name} expires in 12 days`)).toBeVisible()
    await expect(page.getByText(/is EXPIRED/)).toHaveCount(0)

    addBatch('TODAY', p.productId, { qty: 2, price: null, expiry: localDateString() })
    expect(await byBarcode()).toMatchObject({
      nearest_expiry: localDateString(),
      total_stock: 7,
      unit_price: 100
    })
  })

  test('a held basket at an old price is refused in plain words, then sells when re-added', async () => {
    const { page } = ctx
    const p = seedProduct(ctx.dbPath, { unitPrice: 100, quantity: 50 })
    await page.getByPlaceholder(/Scan a barcode/i).click()
    await scanBarcode(page, p.barcode)
    await expect(page.getByRole('button', { name: `Remove ${p.name}` })).toBeVisible()
    await page.keyboard.press('F4') // hold
    await expect(page.getByRole('button', { name: `Remove ${p.name}` })).toHaveCount(0)
    write('UPDATE products SET unit_price = 120 WHERE id = ?', p.productId)
    await page.keyboard.press('F5') // recall

    await page.getByRole('button', { name: /^Pay /i }).click()
    await page.locator('#cash-received').fill('100')
    await dialog(page).getByRole('button', { name: 'Complete Sale' }).click()
    const alert = dialog(page).getByRole('alert')
    await expect(alert).toContainText(
      `The price of ${p.name} is now Rs. 120.00, but this sale has it at Rs. 100.00. Remove it from the sale and add it again.`
    )
    await expect(alert).not.toContainText(/invoking|sale:create|Error:/)
    expect(salesCount()).toBe(0)

    await dialog(page).getByRole('button', { name: 'Cancel' }).click()
    await page.getByRole('button', { name: `Remove ${p.name}` }).click()
    await ringUp(page, p.barcode, p.name)
    await page.locator('#cash-received').fill('120')
    await dialog(page).getByRole('button', { name: 'Complete Sale' }).click()
    await expect.poll(salesCount).toBe(1)
  })

  test('the main process refuses what does not add up, and writes nothing', async () => {
    const { page } = ctx
    const p = seedProduct(ctx.dbPath, { unitPrice: 100, quantity: 4 })
    addBatch('B2', p.productId, { qty: 20, price: 150, expiry: localDateOffset(700) })
    const sell = (qty: number, over: Record<string, unknown> = {}): Promise<unknown> =>
      ipc(
        page,
        `window.electron.createSale(${JSON.stringify({
          items: [
            {
              product_id: p.productId,
              product_name: p.name,
              quantity: qty,
              unit_price: 100,
              line_total: 100 * qty
            }
          ],
          subtotal: 100 * qty,
          discount_amount: 0,
          discount_type: null,
          discount_value: 0,
          tax_amount: 0,
          total: 100 * qty,
          payment_method: 'cash',
          cash_received: 100 * qty,
          card_received: 0,
          change_given: 0,
          ...over
        })})`
      )

    expect(ipcError(await sell(1, { items: [] }))).toMatch(/nothing in this sale/)
    expect(ipcError(await sell(0.5))).toMatch(/Paracetamol 500mg must be a whole number/)
    expect(ipcError(await sell(1, { total: 1, cash_received: 1 }))).toMatch(/total should be/)
    expect(ipcError(await sell(1, { cash_received: 50 }))).toMatch(/Insufficient cash/)
    const tooMany = ipcError(await sell(30))
    expect(tooMany).toMatch(/stock of Paracetamol 500mg: 30 needed, 24 available/)
    expect(tooMany).not.toContain(p.productId)
    write('UPDATE products SET is_active = 0 WHERE id = ?', p.productId)
    expect(ipcError(await sell(1))).toMatch(/Paracetamol 500mg has been discontinued/)
    write('UPDATE products SET is_active = 1 WHERE id = ?', p.productId)
    expect(salesCount()).toBe(0)
    expect([batchQty(p.batchId), batchQty('B2')]).toEqual([4, 20])

    // A line running on into a dearer batch is still charged what was quoted.
    expect(await sell(10)).toMatchObject({ sale_id: expect.any(String) })
    expect(query(ctx.dbPath, 'SELECT total FROM sales')).toEqual([{ total: 1000 }])
    expect([batchQty(p.batchId), batchQty('B2')]).toEqual([0, 14])
  })
})
