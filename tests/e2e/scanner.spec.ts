import { DatabaseSync } from 'node:sqlite'
import { test, expect, type Locator, type Page } from '@playwright/test'
import { launchApp, ipc, type LaunchedApp } from './helpers/app'
import { bootToPos, completeSetup, login } from './helpers/flows'
import { scanBarcode } from './helpers/scanner'
import { expireBatch, query, seedProduct, type SeededProduct } from './helpers/seed'

/**
 * A barcode scanner is a keyboard: it types into whatever has focus and ends
 * with Enter. Scans used to be lost after every sale (focus on <body>), press a
 * focused "+" again, or become a quantity or a cash amount. Everything here
 * scans without touching the scan box first.
 */

const PANADOL = { code: '4791234567890', name: 'Panadol 500mg' }
const AMOX = { code: 'AMOX-250', name: 'Amoxicillin 250mg' }
const CETIRIZINE = { code: '4790000000017', name: 'Cetirizine 10mg' }
const AZITHRO = { code: '4790015000001', name: 'Azithromycin 500mg' }
const SOLD_OUT = { code: '4790099000002', name: 'Salbutamol Inhaler' }
const UNKNOWN = '9999999999994'
const IGNORED = 'Scan ignored. Finish or close this window first.'

let ctx: LaunchedApp
let page: Page

const scanBox = (): Locator => page.getByPlaceholder(/Scan a barcode/i)
const quantityBox = (name: string): Locator =>
  page.getByRole('textbox', { name: `Quantity of ${name}` })
const cartLine = (name: string): Locator => page.getByRole('button', { name: `Remove ${name}` })
const button = (name: string | RegExp): Locator => page.getByRole('button', { name, exact: true })

/** The cart as the store holds it, not as a box on screen shows it. */
const cart = (): Promise<[string, number][]> =>
  page.evaluate(() => {
    const saved = JSON.parse(sessionStorage.getItem('pharmapos.cart.v1') ?? '{"items":[]}')
    return saved.items.map((i: { product: { name: string }; quantity: number }) => [
      i.product.name,
      i.quantity
    ])
  })
const expectCart = (lines: [string, number][]): Promise<void> => expect.poll(cart).toEqual(lines)

const completedSales = (): number =>
  query(ctx.dbPath, "SELECT id FROM sales WHERE status = 'completed'").length

/** A person: well above the 45 ms a fast typist needs per key. */
const typeByHand = (text: string, delay = 90): Promise<void> => page.keyboard.type(text, { delay })

/** Count the error beep's tones without needing to hear them. */
const beeps = (): Promise<number> =>
  page.evaluate(() => (window as unknown as { tones: number }).tones)

/** A fresh till: empty cart, no hold, no dialog, no toasts. */
async function resetTill(): Promise<void> {
  await page.evaluate(() => sessionStorage.removeItem('pharmapos.cart.v1'))
  await page.reload()
  await expect(scanBox()).toBeVisible({ timeout: 20_000 })
  await page.evaluate(() => {
    const w = window as unknown as { tones: number }
    w.tones = 0
    const original = AudioContext.prototype.createOscillator
    AudioContext.prototype.createOscillator = function (this: AudioContext) {
      w.tones++
      return original.call(this)
    }
  })
}

/** Put a product in the cart the way a scan into the box always could. */
async function addLine(product: { code: string; name: string }): Promise<void> {
  await scanBox().fill(product.code)
  await scanBox().press('Enter')
  await expect(cartLine(product.name)).toBeVisible()
}

/** Tap a quantity box and type over the number in it, leaving the caret there. */
async function typeQuantity(name: string, quantity: string): Promise<void> {
  await quantityBox(name).click()
  while ((await quantityBox(name).inputValue()) !== '') await page.keyboard.press('Backspace')
  await typeByHand(quantity, 120)
}

async function finishSale(): Promise<void> {
  const before = completedSales()
  await button(/^Pay /).click()
  await button('Exact').click()
  await button('Complete Sale').click()
  await expect.poll(completedSales, { timeout: 20_000 }).toBe(before + 1)
  await expect(page.getByText(/^Receipt - /)).toBeVisible()
}

async function expectIgnored(): Promise<void> {
  await expect(page.getByText(IGNORED)).toBeVisible()
  await expect.poll(beeps).toBeGreaterThan(0)
}

/** Sell one unit through the real IPC channel, so the product is a best seller. */
async function sellOne(p: SeededProduct): Promise<void> {
  const total = p.unitPrice
  const sale = await ipc(
    page,
    `window.electron.createSale(${JSON.stringify({
      items: [
        {
          product_id: p.productId,
          product_name: p.name,
          quantity: 1,
          unit_price: total,
          line_total: total
        }
      ],
      subtotal: total,
      discount_amount: 0,
      discount_type: null,
      discount_value: 0,
      tax_amount: 0,
      total,
      payment_method: 'cash',
      cash_received: total,
      card_received: 0,
      change_given: 0
    })})`
  )
  expect(sale).toHaveProperty('sale_id')
}

async function bootTill(): Promise<void> {
  ctx = await launchApp()
  page = ctx.page
  await bootToPos(page)
  seedProduct(ctx.dbPath, {
    productId: 'p1',
    batchId: 'b1',
    barcode: PANADOL.code,
    name: PANADOL.name,
    quantity: 500
  })
  seedProduct(ctx.dbPath, {
    productId: 'p2',
    batchId: 'b2',
    barcode: AMOX.code,
    name: AMOX.name,
    quantity: 500
  })
  const quick = seedProduct(ctx.dbPath, {
    productId: 'p3',
    batchId: 'b3',
    barcode: CETIRIZINE.code,
    name: CETIRIZINE.name,
    quantity: 500
  })
  seedProduct(ctx.dbPath, {
    productId: 'p4',
    batchId: 'b4',
    barcode: AZITHRO.code,
    name: AZITHRO.name,
    quantity: 500
  })
  seedProduct(ctx.dbPath, {
    productId: 'p5',
    batchId: 'b5',
    barcode: SOLD_OUT.code,
    name: SOLD_OUT.name,
    quantity: 0
  })
  // One earlier sale, so there is a Quick item to tap.
  await sellOne(quick)
}

for (const delay of [3, 15]) {
  const scan = (code: string): Promise<void> => scanBarcode(page, code, { delay })

  test.describe(`scanning at ${delay} ms per key`, () => {
    test.beforeAll(async () => {
      await bootTill()
    })
    test.afterAll(async () => {
      await ctx?.close()
    })
    test.beforeEach(async () => {
      await resetTill()
      ctx.errors.length = 0
    })
    test.afterEach(() => {
      expect(ctx.errors).toEqual([])
    })

    test('the next customer can be scanned straight after a sale', async () => {
      await scan(PANADOL.code)
      await expectCart([[PANADOL.name, 1]])
      await finishSale()
      await button('Close').last().click()
      await expect(page.getByRole('dialog')).toHaveCount(0)

      await scan(AMOX.code)
      await expectCart([[AMOX.name, 1]])
      expect(await beeps()).toBe(0)
    })

    test('a scan with the focus on nothing goes in', async () => {
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
      await scan(PANADOL.code)
      await expectCart([[PANADOL.name, 1]])
      await expect(scanBox()).toHaveValue('')
      await expect(scanBox()).toBeFocused()
    })

    test('a scan does not press the "+" that was tapped last', async () => {
      await addLine(PANADOL)
      await button('Increase').click()
      await expectCart([[PANADOL.name, 2]])

      await scan(AMOX.code)
      await expectCart([
        [PANADOL.name, 2],
        [AMOX.name, 1]
      ])
    })

    test('a scan does not press the Quick item that was tapped last', async () => {
      await page.getByRole('button', { name: new RegExp(`^${CETIRIZINE.name}`) }).click()
      await expectCart([[CETIRIZINE.name, 1]])

      await scan(AMOX.code)
      await expectCart([
        [CETIRIZINE.name, 1],
        [AMOX.name, 1]
      ])
    })

    test('a scan into a quantity box is a product, not a quantity', async () => {
      await addLine(PANADOL)
      await quantityBox(PANADOL.name).click()

      await scan(AMOX.code)
      await expectCart([
        [PANADOL.name, 1],
        [AMOX.name, 1]
      ])
      await quantityBox(PANADOL.name).click()
      await scan(CETIRIZINE.code)
      await expectCart([
        [PANADOL.name, 1],
        [AMOX.name, 1],
        [CETIRIZINE.name, 1]
      ])
      await expect(quantityBox(PANADOL.name)).toHaveValue('1')
    })

    test('a quantity typed but not confirmed is kept when the next item is scanned', async () => {
      await addLine(PANADOL)
      await typeQuantity(PANADOL.name, '12')

      // The same product: 12 on the counter and one more under the scanner.
      await scan(PANADOL.code)
      await expectCart([[PANADOL.name, 13]])
      await expect(quantityBox(PANADOL.name)).toHaveValue('13')
    })

    test('with the receipt open, a scan closes it and starts the next sale', async () => {
      await addLine(PANADOL)
      await finishSale()

      await scan(AMOX.code)
      await expect(page.getByRole('dialog')).toHaveCount(0)
      await expectCart([[AMOX.name, 1]])
      await expect(scanBox()).toBeFocused()
    })

    test('the payment dialog ignores a scan and keeps the amount', async () => {
      await addLine(PANADOL)
      const sales = completedSales()
      await button(/^Pay /).click()
      const received = page.locator('#cash-received')

      // Tapped on the numpad: the last key pressed still has the focus.
      for (const digit of '1000') await button(digit).click()
      await expect(received).toHaveValue('1000')
      await scan(AMOX.code)
      await expectIgnored()
      await scan(CETIRIZINE.code)
      await expect(received).toHaveValue('1000')

      // Typed into the box itself.
      await received.click()
      await scan(CETIRIZINE.code)
      await expect(received).toHaveValue('1000')

      await page.locator('#customer-phone').click()
      await typeByHand('077')
      await scan(CETIRIZINE.code)
      await expect(page.locator('#customer-phone')).toHaveValue('077')

      // Nothing late: the dialog is still open, nothing sold, nothing added.
      await page.waitForTimeout(400)
      await expect(received).toHaveValue('1000')
      await expect(button('Complete Sale')).toBeVisible()
      expect(completedSales()).toBe(sales)
      await expectCart([[PANADOL.name, 1]])
    })

    test('the numpad works from the keyboard in the payment dialog', async () => {
      await addLine(PANADOL)
      const sales = completedSales()
      await button(/^Pay /).click()
      await expect(button('Complete Sale')).toBeVisible()
      await typeByHand('100')
      await expect(page.locator('#cash-received')).toHaveValue('100')
      await page.waitForTimeout(200)
      await page.keyboard.press('Enter')
      await expect.poll(completedSales, { timeout: 20_000 }).toBe(sales + 1)
    })

    test('Cash In / Out ignores a scan', async () => {
      await button('Cash In / Out').click()
      const amount = page.getByRole('dialog').getByText(/^Rs\.\s/)
      await button('5').click()
      await scan(CETIRIZINE.code)
      await expectIgnored()
      await expect(amount).toHaveText(/^Rs\.\s5$/)

      await page.locator('#cash-reason').click()
      await typeByHand('float')
      await scan(AMOX.code)
      await expect(page.locator('#cash-reason')).toHaveValue('float')
      await expect(page.getByRole('heading', { name: 'Cash In / Out' })).toBeVisible()
      await expectCart([])
    })

    test('a confirmation ignores a scan', async () => {
      await addLine(PANADOL)
      await button('Clear').click()
      await expect(page.getByText('Clear Shopping Cart?')).toBeVisible()
      await scan(AMOX.code)
      await expectIgnored()
      await expect(page.getByText('Clear Shopping Cart?')).toBeVisible()
      await expectCart([[PANADOL.name, 1]])
    })

    test('End Shift ignores a scan', async () => {
      await button('End Shift').click()
      await expect(page.getByText('Closing Cash Count')).toBeVisible()
      const count = page.getByRole('dialog').locator('p.text-4xl')
      await button('7').click()
      await expect(count).toHaveText(/7$/)

      await scan(CETIRIZINE.code)
      await expectIgnored()
      await expect(count).toHaveText(/^Rs\.\s7$/)

      await page.locator('#end-shift-notes').click()
      await scan(AMOX.code)
      await expect(page.locator('#end-shift-notes')).toHaveValue('')
      await expect(count).toHaveText(/^Rs\.\s7$/)
      expect(query(ctx.dbPath, "SELECT id FROM shifts WHERE status = 'active'")).toHaveLength(1)
      await expect(page.getByText('Closing Cash Count')).toBeVisible()
    })

    test('the Browse list searches for a scanned code', async () => {
      await button('Browse').click()
      const search = page.getByRole('dialog').getByRole('searchbox')
      await expect(search).toBeFocused()
      await typeByHand('pan')
      // Nobody pulls the trigger within a quarter second of typing. Any sooner and
      // a busy test machine that stalls inside the code makes "pan" part of it.
      await page.waitForTimeout(300)
      await scan(AMOX.code)
      await expect(search).toHaveValue(AMOX.code)
      await expect(page.getByRole('dialog').getByRole('button', { name: AMOX.name })).toBeVisible()
      await expectCart([])

      // The code is not left over for the next time the list is opened.
      await page.keyboard.press('Escape')
      await expect(page.getByRole('dialog')).toHaveCount(0)
      await page.keyboard.press('F2')
      await expect(search).toHaveValue('')
    })

    test('text left in the scan box is not part of the code', async () => {
      await scanBox().click()
      await typeByHand('pan')
      await expect(scanBox()).toHaveValue('pan')
      await scan(AMOX.code)
      await expectCart([[AMOX.name, 1]])
      await expect(scanBox()).toHaveValue('')

      // Nor does the scan's Enter pick a suggestion the cashier had moved to.
      await typeByHand('azi')
      await expect(page.getByRole('option')).toHaveCount(1)
      await page.keyboard.press('ArrowDown')
      await scan(CETIRIZINE.code)
      await expectCart([
        [AMOX.name, 1],
        [CETIRIZINE.name, 1]
      ])
    })

    for (const pause of [20, 100]) {
      test(`two scans ${pause} ms apart both go in, in order, while the first is looked up`, async () => {
        // Make the first lookup slower than the whole second scan.
        await ctx.app.evaluate(({ ipcMain }) => {
          type Handler = (...args: unknown[]) => unknown
          const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, Handler> })
            ._invokeHandlers
          const channel = 'product:getByBarcode'
          const original = handlers.get(channel)
          if (!original) throw new Error(`no handler for ${channel}`)
          handlers.set(channel, async (...args) => {
            handlers.set(channel, original)
            await new Promise((resolve) => setTimeout(resolve, 1200))
            return original(...args)
          })
        })
        await scan(PANADOL.code)
        await page.waitForTimeout(pause)
        await scan(AMOX.code)
        expect(await cart()).toEqual([])
        await expectCart([
          [PANADOL.name, 1],
          [AMOX.name, 1]
        ])
      })
    }

    test('an unknown code and an item with no stock are refused with a beep', async () => {
      await scan(UNKNOWN)
      await expect(page.getByText(`Nothing matches "${UNKNOWN}"`)).toBeVisible()
      await expect.poll(beeps).toBeGreaterThan(0)

      const before = await beeps()
      await scan(SOLD_OUT.code)
      await expect(page.getByText(`${SOLD_OUT.name} has no stock`)).toBeVisible()
      await expect.poll(beeps).toBeGreaterThan(before)
      await expectCart([])
    })

    test('a sound that cannot play does not stop the next scan', async () => {
      await page.evaluate(() => {
        window.AudioContext = class {
          constructor() {
            throw new Error('no audio device')
          }
        } as unknown as typeof AudioContext
      })
      await scan(UNKNOWN)
      await expect(page.getByText(`Nothing matches "${UNKNOWN}"`)).toBeVisible()
      await scan(AMOX.code)
      await expectCart([[AMOX.name, 1]])
    })
  })
}

test.describe('the till by hand', () => {
  test.beforeAll(async () => {
    await bootTill()
  })
  test.afterAll(async () => {
    await ctx?.close()
  })
  test.beforeEach(async () => {
    await resetTill()
    ctx.errors.length = 0
  })
  test.afterEach(() => {
    expect(ctx.errors).toEqual([])
  })

  test('typing a name at 90 ms a key lists suggestions and adds nothing', async () => {
    await typeByHand('azi')
    await expect(scanBox()).toHaveValue('azi')
    await expect(page.getByRole('option', { name: new RegExp(AZITHRO.name) })).toBeVisible()
    await expectCart([])

    await page.keyboard.press('Enter')
    await expectCart([[AZITHRO.name, 1]])
    await expect(scanBox()).toHaveValue('')
  })

  test('a code that is only part of a product’s barcode, SKU or name is not that product', async () => {
    // Panadol's barcode read without its last digits, and a word from its name.
    for (const partial of [PANADOL.code.slice(0, 9), 'PANADOL']) {
      await scanBarcode(page, partial)
      await expect(page.getByText(`Nothing matches "${partial}"`)).toBeVisible()
    }
    await expectCart([])
    // Typed by a person, the same text still finds it.
    await scanBox().click()
    await typeByHand('panadol')
    await page.keyboard.press('Enter')
    await expectCart([[PANADOL.name, 1]])
  })

  /** A wireless scanner or a busy till: the code stops for a moment, then goes on. */
  const splitScan = async (code: string, after: number, pause: number): Promise<void> => {
    await page.keyboard.type(code.slice(0, after), { delay: 3 })
    await page.waitForTimeout(pause)
    await scanBarcode(page, code.slice(after))
  }

  for (const [after, pause] of [
    [1, 80],
    [3, 80],
    [3, 180]
  ]) {
    test(`a scan that pauses ${pause} ms after ${after} keys is still one scan`, async () => {
      await splitScan(PANADOL.code, after, pause)
      await expectCart([[PANADOL.name, 1]])
      await expect(scanBox()).toHaveValue('')

      // In a quantity box the first keys must not stay behind as a quantity.
      await quantityBox(PANADOL.name).click()
      await splitScan(AMOX.code, after, pause)
      await splitScan(CETIRIZINE.code, after, pause)
      await expectCart([
        [PANADOL.name, 1],
        [AMOX.name, 1],
        [CETIRIZINE.name, 1]
      ])
      await quantityBox(PANADOL.name).click()
      await splitScan(PANADOL.code, after, pause)
      await expectCart([
        [PANADOL.name, 2],
        [AMOX.name, 1],
        [CETIRIZINE.name, 1]
      ])
    })
  }

  test('a quantity typed just before a scan is kept', async () => {
    await scanBarcode(page, PANADOL.code)
    await quantityBox(PANADOL.name).click()
    await page.keyboard.press('Backspace')
    await typeByHand('12', 120)
    await page.waitForTimeout(120)
    await scanBarcode(page, AMOX.code)
    await expectCart([
      [PANADOL.name, 12],
      [AMOX.name, 1]
    ])
  })

  test('a scan that pauses in the Browse list searches for the whole code', async () => {
    await button('Browse').click()
    const search = page.getByRole('dialog').getByRole('searchbox')
    await expect(search).toBeFocused()
    await splitScan(AMOX.code, 3, 80)
    await expect(search).toHaveValue(AMOX.code)
    await expect(page.getByRole('dialog').getByRole('button', { name: AMOX.name })).toBeVisible()
    await expectCart([])
  })

  test('a scan that pauses leaves the cash amount alone', async () => {
    await scanBarcode(page, PANADOL.code)
    await button(/^Pay /).click()
    for (const field of [false, true]) {
      if (field) await page.locator('#cash-received').click()
      await splitScan(CETIRIZINE.code, 3, 80)
      await expect(page.getByText(IGNORED)).toBeVisible()
      await expect(page.locator('#cash-received')).toHaveValue('')
    }
  })

  test('a scanner that adds or drops a leading zero still finds the product', async () => {
    await scanBarcode(page, `0${PANADOL.code}`)
    await expectCart([[PANADOL.name, 1]])
  })

  test('selecting a quantity and typing over it replaces it', async () => {
    await scanBarcode(page, PANADOL.code)
    await quantityBox(PANADOL.name).fill('10')
    await page.keyboard.press('Enter')
    await expectCart([[PANADOL.name, 10]])
    // fill() selects the text and types over it in the frame the box gets focus.
    for (const quantity of [3, 10, 4]) {
      await quantityBox(PANADOL.name).fill(String(quantity))
      await quantityBox(PANADOL.name).blur()
      await expectCart([[PANADOL.name, quantity]])
    }
  })

  test('a slow screen does not leave the old digit in a retyped quantity', async () => {
    await addLine(PANADOL)
    // A busy till: the next frame comes long after the keys do.
    await page.evaluate(() => {
      const nextFrame = window.requestAnimationFrame.bind(window)
      window.requestAnimationFrame = (run) =>
        window.setTimeout(() => nextFrame(run), 400) as unknown as number
    })
    // The finger lands in front of the digit.
    await quantityBox(PANADOL.name).click({ position: { x: 4, y: 20 } })
    await page.keyboard.press('Backspace')
    await typeByHand('12', 60)
    await page.keyboard.press('Enter')
    await expectCart([[PANADOL.name, 12]])
  })

  test('a quantity typed at 120 ms a key is applied whole, on Enter', async () => {
    await addLine(PANADOL)
    await quantityBox(PANADOL.name).click()
    await page.keyboard.press('Backspace')
    await page.keyboard.press('1')
    await page.waitForTimeout(120)
    await page.keyboard.press('2')
    // Neither a half-typed 1 nor the 12 before it is confirmed.
    expect(await cart()).toEqual([[PANADOL.name, 1]])
    await page.keyboard.press('Enter')
    await expectCart([[PANADOL.name, 12]])
    await expect(scanBox()).toBeFocused()
  })

  test('a typed quantity counts when the cashier taps or presses on without Enter', async () => {
    await addLine(PANADOL)
    await typeQuantity(PANADOL.name, '4')
    await button('Increase').click()
    await expectCart([[PANADOL.name, 5]])

    await typeQuantity(PANADOL.name, '7')
    await page.keyboard.press('F9')
    await expect(page.getByRole('dialog').getByText('7 items')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.getByRole('dialog')).toHaveCount(0)

    await typeQuantity(PANADOL.name, '9')
    await page.keyboard.press('F4')
    await expectCart([])
    await page.keyboard.press('F5')
    await expectCart([[PANADOL.name, 9]])
  })

  test('a quantity over the stock is held at the stock', async () => {
    await addLine(PANADOL)
    await typeQuantity(PANADOL.name, '900')
    await page.keyboard.press('Enter')
    await expectCart([[PANADOL.name, 500]])
    await expect(quantityBox(PANADOL.name)).toHaveValue('500')
    await expect(page.getByText(`Only 500 ${PANADOL.name} in stock`)).toBeVisible()
  })

  test('focus goes back to the scan box after every till action', async () => {
    await addLine(PANADOL)
    await finishSale()
    await button('Close').last().click()
    await expect(scanBox()).toBeFocused()

    await addLine(PANADOL)
    await button('Hold').click()
    await expect(scanBox()).toBeFocused()
    await button('Recall').click()
    await expectCart([[PANADOL.name, 1]])
    await expect(scanBox()).toBeFocused()

    await button('Clear').click()
    await button('Clear Cart').click()
    await expectCart([])
    await expect(scanBox()).toBeFocused()

    await addLine(PANADOL)
    await cartLine(PANADOL.name).click()
    await expectCart([])
    await expect(scanBox()).toBeFocused()

    await button('Cash In / Out').click()
    await button('Cancel').click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(scanBox()).toBeFocused()

    await button('End Shift').click()
    await button('Cancel').click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(scanBox()).toBeFocused()

    // Blank space, with the focus on nothing: typing still lands in the box.
    await page.getByRole('heading', { name: 'Quick items' }).click()
    await expect(scanBox()).toBeFocused()

    // But not out of a field the cashier is using.
    await addLine(PANADOL)
    await quantityBox(PANADOL.name).click()
    await page.waitForTimeout(300)
    await expect(quantityBox(PANADOL.name)).toBeFocused()
  })

  test('function keys do nothing while a dialog is open', async () => {
    await addLine(AMOX)
    await page.keyboard.press('F4')
    await expectCart([])
    await addLine(PANADOL)
    await page.keyboard.press('F9')
    await expect(button('Complete Sale')).toBeVisible()

    for (const key of ['F4', 'F5', 'F8', 'F9', 'F2']) {
      await page.keyboard.press(key)
      await page.waitForTimeout(150)
      await expect(page.locator('[role="dialog"], [role="alertdialog"]')).toHaveCount(1)
      expect(await cart(), key).toEqual([[PANADOL.name, 1]])
    }
    await expect(page.getByRole('dialog').getByText('Rs. 25.00').first()).toBeVisible()
  })

  test('Escape closes an idle payment dialog and keeps the cart', async () => {
    await addLine(PANADOL)
    await button(/^Pay /).click()
    await expect(button('Complete Sale')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expectCart([[PANADOL.name, 1]])
  })

  test('stock on its expiry date is sold with a warning, not called expired', async () => {
    const d = new Date()
    const today = [d.getFullYear(), d.getMonth() + 1, d.getDate()]
      .map((n) => String(n).padStart(2, '0'))
      .join('-')
    expireBatch(ctx.dbPath, 'b4', today)
    await scanBarcode(page, AZITHRO.code)
    await expect(page.getByText(`${AZITHRO.name} expires today`)).toBeVisible()
    await expect(page.getByText(/is EXPIRED/)).toHaveCount(0)
    await expectCart([[AZITHRO.name, 1]])
  })

  test('F5 asks before it replaces a cart', async () => {
    await addLine(AMOX)
    await page.keyboard.press('F4')
    await expectCart([])
    await addLine(PANADOL)

    await page.keyboard.press('F5')
    await expect(page.getByText('Replace Current Cart?')).toBeVisible()
    // A stray Enter does not confirm.
    await page.keyboard.press('Enter')
    await expect(page.getByRole('alertdialog')).toHaveCount(0)
    await expectCart([[PANADOL.name, 1]])

    await page.keyboard.press('F5')
    await button('Recall Sale').click()
    await expectCart([[AMOX.name, 1]])
  })

  test('a stray Enter does not confirm a destructive question', async () => {
    await addLine(AMOX)
    await page.keyboard.press('F4')
    await expectCart([])
    await addLine(PANADOL)
    await button('Hold').click()
    await expect(page.getByText('Replace the sale already on hold?')).toBeVisible()
    await expect(button('Cancel')).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(page.getByRole('alertdialog')).toHaveCount(0)
    await expectCart([[PANADOL.name, 1]])
  })

  test('text that arrives at scanner speed without Enter is kept where it was sent', async () => {
    // An on-screen keyboard's word suggestion, or a scan whose Enter was lost.
    await scanBox().click()
    await page.keyboard.type('Azithro')
    await expect(scanBox()).toHaveValue('Azithro')
    await expect(page.getByRole('option', { name: new RegExp(AZITHRO.name) })).toBeVisible()
    await expectCart([])

    // From a quantity box it goes to the scan box: it is never a quantity.
    await addLine(PANADOL)
    await quantityBox(PANADOL.name).click()
    await page.keyboard.type(CETIRIZINE.code)
    await expect(scanBox()).toHaveValue(CETIRIZINE.code)
    await expect(quantityBox(PANADOL.name)).toHaveValue('1')
    await expectCart([[PANADOL.name, 1]])

    await button(/^Pay /).click()
    await page.locator('#customer-phone').click()
    await page.keyboard.type('0771234567')
    await expect(page.locator('#customer-phone')).toHaveValue('0771234567')
  })

  test('a refund quantity can be typed and refunded without leaving the box', async () => {
    await button('Sales').click()
    await page.getByRole('row').filter({ hasText: 'R-' }).first().click()
    await button('Refund').click()
    const refund = page.getByRole('dialog', { name: /^Refund R-/ })
    const box = refund.getByRole('textbox', { name: /^Refund quantity for/ }).first()
    await box.click()
    await page.keyboard.press('Backspace')
    await page.keyboard.press('1')
    await expect(refund.getByRole('button', { name: /^Refund Rs\./ })).toBeEnabled()
    await expect(refund.getByTestId('refund-amount')).toHaveText('Rs. 25.00')
    await expect(box).toBeFocused()
  })

  test('other screens still take a scan into their own field', async () => {
    await button('Inventory').click()
    const search = page.getByPlaceholder(/Search/i).first()
    await search.click()
    await scanBarcode(page, PANADOL.code, { delay: 3 })
    await expect(search).toHaveValue(PANADOL.code)
  })
})

test.describe('Quick items', () => {
  test('prices are read again when the window gets focus and when the date changes', async () => {
    ctx = await launchApp()
    page = ctx.page
    try {
      await bootToPos(page)
      const p = seedProduct(ctx.dbPath, { name: CETIRIZINE.name, unitPrice: 25 })
      await sellOne(p)
      const setPrice = (price: number): void => {
        const db = new DatabaseSync(ctx.dbPath)
        db.prepare('UPDATE products SET unit_price = ? WHERE id = ?').run(price, p.productId)
        db.close()
      }
      const tile = page.getByRole('button', { name: new RegExp(`^${p.name}`) })

      // A clock the test can move, with the till left open on this screen.
      await page.clock.install()
      await page.reload()
      await expect(tile).toContainText('Rs. 25.00')

      setPrice(30)
      await page.evaluate(() => window.dispatchEvent(new Event('focus')))
      await expect(tile).toContainText('Rs. 30.00')

      setPrice(35)
      await page.clock.fastForward('00:31')
      await page.waitForTimeout(300)
      await expect(tile).toContainText('Rs. 30.00')
      await page.clock.fastForward('24:00:00')
      await expect(tile).toContainText('Rs. 35.00')
      await tile.click()
      await expect(button('Pay Rs. 35.00')).toBeVisible()
    } finally {
      await ctx.close()
    }
  })
})

test.describe('Start Shift', () => {
  test('a scan leaves the opening cash alone; typing and Enter still work', async () => {
    ctx = await launchApp()
    page = ctx.page
    try {
      await completeSetup(page)
      await login(page)
      const amount = page.locator('p.text-4xl')
      const active = (): number =>
        query(ctx.dbPath, "SELECT id FROM shifts WHERE status = 'active'").length

      for (const delay of [3, 15]) {
        await scanBarcode(page, CETIRIZINE.code, { delay })
        await page.waitForTimeout(300)
        await expect(amount).toHaveText(/0\.00$/)

        // With a tapped key holding the focus.
        await button('5').click()
        await scanBarcode(page, CETIRIZINE.code, { delay })
        await page.waitForTimeout(300)
        await expect(amount).toHaveText(/^Rs\.\s5$/)
        await button('Backspace').click()
      }
      expect(active()).toBe(0)

      await typeByHand('5000')
      await expect(amount).toHaveText(/^Rs\.\s5000$/)
      await page.waitForTimeout(200)
      await page.keyboard.press('Enter')
      await expect.poll(active, { timeout: 10_000 }).toBe(1)
    } finally {
      await ctx.close()
    }
  })
})
