import { test, expect, type Locator, type Page } from '@playwright/test'
import { launchApp, ipc, type LaunchedApp } from './helpers/app'
import { bootToPos, startShift } from './helpers/flows'
import { query, seedProduct } from './helpers/seed'
import { scanBarcode } from './helpers/scanner'
import { writeXlsx } from './helpers/xlsx'
import { DatabaseSync } from 'node:sqlite'

let ctx: LaunchedApp
let page: Page

test.beforeEach(async () => {
  ctx = await launchApp()
  page = ctx.page
  await bootToPos(page)
})

test.afterEach(async () => {
  await ctx?.close()
})

const nav = (name: string): Promise<void> =>
  page.getByRole('button', { name: new RegExp(`^${name}$`) }).click()

function run(sql: string, ...params: (string | number | null)[]): void {
  const db = new DatabaseSync(ctx.dbPath)
  try {
    db.prepare(sql).run(...params)
  } finally {
    db.close()
  }
}

async function editProduct(name: string): Promise<Locator> {
  await page.getByRole('row').filter({ hasText: name }).getByLabel('Edit product').click()
  return page.getByRole('dialog', { name: 'Edit Product' })
}

/** A tap on the dimmed area beside the dialog. */
const tapOutside = (): Promise<void> => page.mouse.click(8, 8)

const FUTURE = new Date(Date.now() + 365 * 864e5).toISOString().split('T')[0]

test.describe('product form', () => {
  test('a product with no SKU can be updated, and a failed save says why', async () => {
    const p = seedProduct(ctx.dbPath)
    await nav('Inventory')

    let dialog = await editProduct(p.name)
    await dialog.getByLabel('Product Name').fill('Paracetamol renamed')
    await dialog.getByRole('button', { name: 'Update Product' }).click()
    await expect(dialog).toBeHidden()
    expect(query(ctx.dbPath, 'SELECT name, sku FROM products')).toEqual([
      { name: 'Paracetamol renamed', sku: null }
    ])

    dialog = await editProduct('Paracetamol renamed')
    await dialog.getByLabel('Product Name').fill('')
    await dialog.getByRole('button', { name: 'Update Product' }).click()
    await expect(dialog.getByText('Product name is required')).toBeVisible()
    await expect(dialog.getByText(/Check the highlighted fields/)).toBeVisible()
  })

  test('a price change reaches batches at the old price, and names those that keep theirs', async () => {
    const p = seedProduct(ctx.dbPath)
    run('UPDATE stock_batches SET selling_price = 25 WHERE id = ?', p.batchId)
    for (const [id, price] of [
      ['b-own-1', 30],
      ['b-own-2', 31]
    ] as const) {
      run(
        `INSERT INTO stock_batches (id, product_id, quantity, cost_price, selling_price, expiry_date,
                                    received_date, created_at)
         VALUES (?, ?, 5, 15, ?, ?, ?, ?)`,
        id,
        p.productId,
        price,
        FUTURE,
        FUTURE,
        FUTURE
      )
    }
    await nav('Inventory')
    const dialog = await editProduct(p.name)
    await dialog.getByLabel('Unit Price').fill('40')
    await dialog.getByRole('button', { name: 'Update Product' }).click()

    await expect(page.getByText('2 batches keep their own price')).toBeVisible()
    expect(query(ctx.dbPath, 'SELECT id, selling_price FROM stock_batches ORDER BY id')).toEqual([
      { id: 'b-own-1', selling_price: 30 },
      { id: 'b-own-2', selling_price: 31 },
      { id: p.batchId, selling_price: null }
    ])
    expect(
      query(
        ctx.dbPath,
        `SELECT entity_id FROM audit_log
         WHERE action = 'STOCK_BATCH_UPDATED' AND details LIKE '%followsProductPrice%'`
      )
    ).toEqual([{ entity_id: p.batchId }])
  })

  test('emptying a batch selling price means "use the product price"', async () => {
    const p = seedProduct(ctx.dbPath)
    // The seed writes a timestamp as received_date; the app only stores dates.
    run(
      `UPDATE stock_batches SET selling_price = 30, received_date = '2026-01-01' WHERE id = ?`,
      p.batchId
    )
    await nav('Inventory')
    await page.getByRole('tab', { name: 'Stock Batches' }).click()
    await page.getByRole('button', { name: 'Edit batch' }).click()
    const dialog = page.getByRole('dialog', { name: 'Edit Stock Batch' })
    await dialog.getByLabel('Selling Price').fill('')
    await dialog.getByRole('button', { name: 'Update Batch' }).click()
    await expect(dialog).toBeHidden()
    expect(query(ctx.dbPath, 'SELECT selling_price FROM stock_batches')).toEqual([
      { selling_price: null }
    ])
  })

  test('a tap outside keeps what was typed; Escape, Cancel and X still close', async () => {
    await nav('Inventory')
    const dialog = page.getByRole('dialog', { name: 'Add New Product' })
    const open = async (): Promise<void> => {
      await page.getByRole('button', { name: 'Add Product' }).click()
      await expect(dialog.getByLabel('Product Name')).toHaveValue('')
      await expect(dialog.getByText('Product name is required')).toBeHidden()
    }

    await open()
    await dialog.getByRole('button', { name: 'Create Product' }).click()
    await expect(dialog.getByText('Product name is required')).toBeVisible()
    await dialog.getByLabel('Product Name').fill('Half typed')
    await tapOutside()
    await page.waitForTimeout(300)
    await expect(dialog.getByLabel('Product Name')).toHaveValue('Half typed')

    const close = dialog.getByRole('button', { name: 'Close' })
    expect((await close.boundingBox())!.width).toBeGreaterThanOrEqual(48)
    await close.click()
    await expect(dialog).toBeHidden()

    // Reopens blank, with no leftover error.
    await open()
    await dialog.getByLabel('Product Name').fill('Again')
    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()
    await open()
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    await expect(dialog).toBeHidden()
  })

  test('a scan into Barcode moves on instead of saving the product', async () => {
    await nav('Inventory')
    await page.getByRole('button', { name: 'Add Product' }).click()
    const dialog = page.getByRole('dialog', { name: 'Add New Product' })
    await dialog.getByLabel('Product Name').fill('Scanned item')
    await dialog.getByLabel('Cost Price').fill('10')
    await dialog.getByLabel('Unit Price').fill('20')
    await dialog.getByLabel('Barcode').focus()
    await scanBarcode(page, '4790000111')

    await expect(dialog).toBeVisible()
    await expect(dialog.getByLabel('Barcode')).toHaveValue('4790000111')
    await expect(dialog.getByLabel('Category')).toBeFocused()
    expect(query(ctx.dbPath, 'SELECT id FROM products')).toHaveLength(0)
  })

  test('category and supplier can be cleared; inactive suppliers are not offered', async () => {
    const p = seedProduct(ctx.dbPath)
    run(`INSERT INTO categories (id, name, created_at) VALUES ('c1', 'Analgesics', ?)`, FUTURE)
    run(
      `INSERT INTO suppliers (id, name, lead_time_days, is_active, created_at)
       VALUES ('s1', 'Acme', 3, 1, ?), ('s2', 'Gone Ltd', 3, 0, ?)`,
      FUTURE,
      FUTURE
    )
    run(`UPDATE products SET category_id = 'c1', supplier_id = 's1' WHERE id = ?`, p.productId)
    await nav('Inventory')

    const dialog = await editProduct(p.name)
    await dialog.getByLabel('Supplier').click()
    await expect(page.getByRole('option', { name: 'Gone Ltd' })).toBeHidden()
    await page.getByRole('option', { name: 'None' }).click()
    await dialog.getByLabel('Category').click()
    await page.getByRole('option', { name: 'None' }).click()
    await dialog.getByRole('button', { name: 'Update Product' }).click()
    await expect(dialog).toBeHidden()
    expect(query(ctx.dbPath, 'SELECT category_id, supplier_id FROM products')).toEqual([
      { category_id: null, supplier_id: null }
    ])

    await page.getByRole('tab', { name: 'Suppliers' }).click()
    await page.getByRole('button', { name: 'Reactivate supplier' }).click()
    await expect(page.getByRole('button', { name: 'Reactivate supplier' })).toBeHidden()
    expect(query(ctx.dbPath, "SELECT is_active FROM suppliers WHERE id = 's2'")).toEqual([
      { is_active: 1 }
    ])
  })
})

test.describe('stock', () => {
  test('a tracked product needs an expiry date; one that does not track it does not', async () => {
    const p = seedProduct(ctx.dbPath)
    const receive = `window.electron.createStockBatch('x', ${JSON.stringify({
      product_id: p.productId,
      quantity: 5,
      cost_price: 10
    })})`
    expect(await ipc(page, receive)).toMatchObject({
      success: false,
      error: expect.stringMatching(/expiry date/i)
    })

    await nav('Inventory')
    const dialog = await editProduct(p.name)
    await dialog.getByRole('switch', { name: 'Track expiry' }).click()
    await dialog.getByRole('button', { name: 'Update Product' }).click()
    await expect(dialog).toBeHidden()
    expect(await ipc(page, receive)).toMatchObject({ success: true })
  })

  test('a discontinued product with stock stays listed, and leaves the low-stock banner', async () => {
    const p = seedProduct(ctx.dbPath, { quantity: 2 })
    await nav('Inventory')
    const banner = page.getByRole('status').filter({ hasText: 'Low Stock Alert' })
    await expect(banner).toBeVisible()

    await page.getByRole('row').filter({ hasText: p.name }).getByLabel('Delete product').click()
    await page.getByRole('button', { name: 'Discontinue' }).click()
    await expect(banner).toBeHidden()

    await page.getByRole('tab', { name: 'Stock Batches' }).click()
    await expect(page.getByRole('row').filter({ hasText: p.name })).toContainText('Discontinued')
  })
})

test.describe('re-import', () => {
  test('a sheet with no codes imported twice does not duplicate products or stock', async () => {
    const file = writeXlsx([
      ['Name', 'Generic Name', 'Cost Price', 'Unit Price', 'Current Stock', 'Expiry Date'],
      ['Panadol', 'Paracetamol', 6, 12, 30, FUTURE]
    ])
    await ctx.app.evaluate(({ dialog }, picked) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [picked] })) as never
    }, file)
    await nav('Inventory')
    const dialog = page.getByRole('dialog', { name: /Excel Import Complete/ })

    await page.getByRole('button', { name: /Import Excel/ }).click()
    await expect(dialog.getByText(/1 product imported/)).toBeVisible()
    await tapOutside()
    await page.waitForTimeout(300)
    await expect(dialog).toBeVisible()
    await dialog.getByRole('button', { name: 'Close' }).first().click()

    await page.getByRole('button', { name: /Import Excel/ }).click()
    await expect(dialog.getByRole('list', { name: 'Skipped rows' })).toContainText(
      'same name, generic name and unit'
    )
    expect(query(ctx.dbPath, 'SELECT id FROM products')).toHaveLength(1)
    expect(query(ctx.dbPath, 'SELECT quantity, selling_price FROM stock_batches')).toEqual([
      { quantity: 30, selling_price: null }
    ])
  })
})

/** Create a user as the admin, then sign the window in as them. */
async function signInAs(role: 'cashier' | 'manager'): Promise<void> {
  const password = 'rolepass123'
  await ipc(
    page,
    `window.electron.users.create('', ${JSON.stringify({
      username: role,
      password,
      full_name: `Test ${role}`,
      role
    })})`
  )
  const [{ id }] = query<{ id: string }>(
    ctx.dbPath,
    `SELECT id FROM users WHERE username = ?`,
    role
  )
  await ipc(page, `window.electron.logout()`)
  await ipc(page, `window.electron.login({ userId: '${id}', password: '${password}' })`)
  await page.reload()
  await startShift(page)
}

test.describe('customers', () => {
  const add = (data: Record<string, unknown>): Promise<unknown> =>
    ipc(page, `window.electron.customers.create('x', ${JSON.stringify(data)})`)

  test('clearing a field on edit clears it, and a tap outside keeps the form', async () => {
    await add({
      name: 'Nimal Perera',
      phone: '0771234567',
      email: 'n@example.com',
      address: '12 Galle Road',
      notes: 'Allergic to aspirin'
    })
    await nav('Customers')
    await page.getByRole('button', { name: /Nimal Perera/ }).click()
    await page.getByRole('button', { name: 'Edit' }).click()
    const dialog = page.getByRole('dialog', { name: 'Edit Customer' })
    for (const label of ['Phone', 'Email', 'Address', 'Notes']) {
      await dialog.getByLabel(label).fill('')
    }
    await tapOutside()
    await page.waitForTimeout(300)
    await expect(dialog).toBeVisible()
    await dialog.getByRole('button', { name: 'Update' }).click()
    await expect(dialog).toBeHidden()
    expect(query(ctx.dbPath, 'SELECT phone, email, address, notes FROM customers')).toEqual([
      { phone: null, email: null, address: null, notes: null }
    ])
  })

  test('search finds a number however it is written, and takes % and _ literally', async () => {
    await add({ name: 'Nimal Perera', phone: '0771234567' })
    await add({ name: 'A_B Traders' })
    const names = async (q: string): Promise<string[]> =>
      (
        (await ipc(page, `window.electron.customers.list(${JSON.stringify(q)})`)) as {
          name: string
        }[]
      ).map((c) => c.name)
    expect(await names('077 123 4567')).toEqual(['Nimal Perera'])
    expect(await names('+94771234567')).toEqual(['Nimal Perera'])
    expect(await names('_')).toEqual(['A_B Traders'])
    expect(await names('%')).toEqual([])
  })

  test('a removed customer can be restored; an erased one never', async () => {
    const made = (await add({ name: 'Nimal Perera', phone: '0771234567' })) as { id: string }
    const gone = (await add({ name: 'Erase Me', phone: '0712223333' })) as { id: string }
    await ipc(page, `window.electron.customers.delete('x', '${made.id}')`)
    await ipc(page, `window.electron.customers.erase('x', '${gone.id}')`)
    await nav('Customers')

    // Offered on the clash.
    await page.getByRole('button', { name: 'Add', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'New Customer' })
    await dialog.getByLabel('Name').fill('Nimal again')
    await dialog.getByLabel('Phone').fill('077 123 4567')
    await dialog.getByRole('button', { name: 'Create' }).click()
    await dialog.getByRole('button', { name: 'Restore Nimal Perera' }).click()
    await expect(dialog).toBeHidden()
    expect(query(ctx.dbPath, 'SELECT is_active FROM customers WHERE id = ?', made.id)).toEqual([
      { is_active: 1 }
    ])

    // And from the filter, which never lists an erased customer.
    await ipc(page, `window.electron.customers.delete('x', '${made.id}')`)
    await page.getByRole('switch', { name: 'Show removed' }).click()
    await expect(page.getByRole('button', { name: /Erased customer/ })).toBeHidden()
    await page.getByRole('button', { name: /Nimal Perera/ }).click()
    await page.getByRole('button', { name: 'Restore' }).click()
    await expect(page.getByRole('button', { name: 'Edit' })).toBeVisible()
    expect(await ipc(page, `window.electron.customers.restore('x', '${gone.id}')`)).toMatch(
      /THREW.*cannot be restored/
    )
    expect(
      query(ctx.dbPath, "SELECT details FROM audit_log WHERE action = 'CUSTOMER_ERASED'")
    ).toEqual([{ details: expect.not.stringContaining('Erase Me') }])
  })

  test('a cashier is not offered what the server refuses', async () => {
    const made = (await add({ name: 'Nimal Perera', phone: '0771234567' })) as { id: string }
    await add({ name: 'Removed One', phone: '0712223333' })
    await ipc(
      page,
      `window.electron.customers.list('Removed').then(r => window.electron.customers.delete('x', r[0].id))`
    )
    await signInAs('cashier')
    await nav('Customers')
    await page.getByRole('button', { name: /Nimal Perera/ }).click()
    await expect(page.getByRole('heading', { name: 'Nimal Perera' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Edit' })).toBeHidden()
    await expect(page.getByRole('button', { name: 'Remove' })).toBeHidden()
    await expect(page.getByRole('switch', { name: 'Show removed' })).toBeHidden()

    await page.getByRole('button', { name: 'Add', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'New Customer' })
    await dialog.getByLabel('Name').fill('Someone')
    await dialog.getByLabel('Phone').fill('0712223333')
    await dialog.getByRole('button', { name: 'Create' }).click()
    await expect(dialog.getByText(/A manager can restore them/)).toBeVisible()
    await expect(dialog.getByRole('button', { name: /^Restore/ })).toBeHidden()
    expect(String(await ipc(page, `window.electron.customers.restore('x', '${made.id}')`))).toMatch(
      /Permission denied/
    )
  })
})

test.describe('users page', () => {
  test('a manager sees the list but none of the admin actions', async () => {
    await signInAs('manager')
    await nav('Users')
    await expect(page.getByRole('cell', { name: /Test manager/ })).toBeVisible()
    for (const name of ['Add User', 'Edit', 'Password', 'Deactivate']) {
      await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0)
    }
  })

  test('an admin still has them, and the form survives a tap outside', async () => {
    await nav('Users')
    await page.getByRole('button', { name: 'Add User' }).click()
    const dialog = page.getByRole('dialog', { name: 'Create User' })
    await dialog.getByLabel('Username').fill('half')
    await tapOutside()
    await page.waitForTimeout(300)
    await expect(dialog.getByLabel('Username')).toHaveValue('half')
  })
})
