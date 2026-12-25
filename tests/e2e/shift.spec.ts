import { test, expect } from '@playwright/test'
import { launchApp, ipc, ipcError, type LaunchedApp } from './helpers/app'
import { ADMIN, completeSetup, login, startShift } from './helpers/flows'
import { query, seedUser } from './helpers/seed'

let ctx: LaunchedApp

test.beforeEach(async () => {
  ctx = await launchApp()
  await completeSetup(ctx.page)
  await login(ctx.page)
})

test.afterEach(async () => {
  await ctx?.close()
})

/**
 * H22. These channels had no permission check, no ownership check and no status
 * check, and took the actor from the IPC payload — so a renderer could open a
 * shift in another cashier's name, close someone else's shift and rewrite their
 * cash figure, or re-close a shift that had already been counted.
 */
test.describe('shift guards', () => {
  test('the actor comes from the session, not the payload', async () => {
    const started = await ipc(ctx.page, `window.electron.startShift({ openingCash: 5000 })`)
    expect(started).toMatchObject({ success: true })

    const active = await ipc(ctx.page, `window.electron.getActiveShift()`)
    expect(active).toMatchObject({ opening_cash: 5000, status: 'active' })

    const [row] = query<{ user_id: string }>(ctx.dbPath, 'SELECT user_id FROM shifts')
    const [admin] = query<{ id: string }>(ctx.dbPath, 'SELECT id FROM users')
    expect(row.user_id).toBe(admin.id)
  })

  test('only one shift can be open per user', async () => {
    await ipc(ctx.page, `window.electron.startShift({ openingCash: 5000 })`)
    const second = await ipc(ctx.page, `window.electron.startShift({ openingCash: 100 })`)
    expect(String(second)).toMatch(/already have a shift open/i)
    expect(query(ctx.dbPath, "SELECT id FROM shifts WHERE status='active'")).toHaveLength(1)
  })

  test('a negative opening float is refused', async () => {
    const bad = await ipc(ctx.page, `window.electron.startShift({ openingCash: -5 })`)
    expect(String(bad)).toMatch(/valid opening float/i)
  })

  test('ending a shift that does not exist throws instead of reporting success', async () => {
    const bogus = await ipc(
      ctx.page,
      `window.electron.endShift({ shiftId: 'no-such-shift', closingCash: 0 })`
    )
    expect(String(bogus)).toMatch(/no longer exists/i)
  })

  test('a reconciled shift cannot be re-closed', async () => {
    await ipc(ctx.page, `window.electron.startShift({ openingCash: 5000 })`)
    const active = (await ipc(ctx.page, `window.electron.getActiveShift()`)) as { id: string }

    const closed = await ipc(
      ctx.page,
      `window.electron.endShift({ shiftId: ${JSON.stringify(active.id)}, closingCash: 4800 })`
    )
    expect(closed).toMatchObject({ success: true })

    const again = await ipc(
      ctx.page,
      `window.electron.endShift({ shiftId: ${JSON.stringify(active.id)}, closingCash: 0 })`
    )
    expect(String(again)).toMatch(/already been closed/i)

    // The original count survived the second attempt.
    const [row] = query<{ closing_cash: number; status: string }>(
      ctx.dbPath,
      'SELECT closing_cash, status FROM shifts WHERE id = ?',
      active.id
    )
    expect(row).toMatchObject({ closing_cash: 4800, status: 'closed' })
  })

  test('a negative closing count is refused', async () => {
    await ipc(ctx.page, `window.electron.startShift({ openingCash: 100 })`)
    const active = (await ipc(ctx.page, `window.electron.getActiveShift()`)) as { id: string }
    const bad = await ipc(
      ctx.page,
      `window.electron.endShift({ shiftId: ${JSON.stringify(active.id)}, closingCash: -1 })`
    )
    expect(String(bad)).toMatch(/counted cash/i)
  })
})

const CASHIER = { id: 'e2e-cashier', username: 'cashier1', fullName: 'Kamal Cashier', pin: '2468' }
const MANAGER = { id: 'e2e-manager', username: 'manager1', fullName: 'Mala Manager', pin: '1357' }

interface AuditRow {
  user_id: string
  user_name: string
  details: string
}

const auditRows = (action: string): AuditRow[] =>
  query<AuditRow>(
    ctx.dbPath,
    'SELECT user_id, user_name, details FROM audit_log WHERE action = ? ORDER BY timestamp',
    action
  )

/** Switch this renderer's session; the previous one is replaced. */
async function signInAs(user: { id: string; pin: string }): Promise<void> {
  expect(
    await ipc(ctx.page, `window.electron.login({ userId: '${user.id}', pin: '${user.pin}' })`)
  ).toMatchObject({ success: true })
}

/** The cashier opens a shift with Rs. 1000, pays out 200 and goes home. */
async function cashierLeavesShiftOpen(): Promise<string> {
  seedUser(ctx.dbPath, CASHIER)
  seedUser(ctx.dbPath, { ...MANAGER, role: 'manager' })
  await signInAs(CASHIER)
  const started = (await ipc(ctx.page, `window.electron.startShift({ openingCash: 1000 })`)) as {
    shiftId: string
  }
  await ipc(
    ctx.page,
    `window.electron.shifts.recordCashMovement({ type: 'out', amount: 200, reason: 'milk' })`
  )
  return started.shiftId
}

/**
 * A shift whose cashier has gone home (or left the job) could not be closed from
 * anywhere in the app, and one closed by somebody else was logged in the audit
 * trail as the cashier's own doing.
 */
test.describe('closing a shift somebody else left open', () => {
  test('a manager lists it, and closes it with a count and a reason under their own name', async () => {
    const shiftId = await cashierLeavesShiftOpen()
    await signInAs(MANAGER)

    const open = (await ipc(ctx.page, `window.electron.shifts.listOpen()`)) as {
      started_at: string
    }[]
    expect(open).toHaveLength(1)
    expect(open[0]).toMatchObject({
      id: shiftId,
      user_id: CASHIER.id,
      user_name: CASHIER.fullName,
      user_active: true,
      opening_cash: 1000,
      expected_cash: 800,
      is_own: false
    })
    // An instant, not SQLite's zone-less text, which JS would read 5h30m early.
    expect(Math.abs(new Date(open[0].started_at).getTime() - Date.now())).toBeLessThan(60_000)

    expect(
      await ipc(
        ctx.page,
        `window.electron.shifts.closeForUser({ shiftId: '${shiftId}', closingCash: 750, reason: ' Went home sick ' })`
      )
    ).toEqual({ success: true, expectedCash: 800, cashDifference: -50 })

    expect(
      query(ctx.dbPath, 'SELECT status, closing_cash, notes FROM shifts WHERE id = ?', shiftId)
    ).toEqual([{ status: 'closed', closing_cash: 750, notes: 'Went home sick' }])

    const [ended] = auditRows('SHIFT_ENDED')
    expect(ended).toMatchObject({ user_id: MANAGER.id, user_name: MANAGER.fullName })
    expect(JSON.parse(ended.details)).toMatchObject({
      shift_user_id: CASHIER.id,
      shift_user_name: CASHIER.fullName,
      expected_cash: 800,
      closing_cash: 750,
      cash_difference: -50,
      notes: 'Went home sick'
    })
    // Nobody signed out: no entry may claim the cashier did.
    expect(auditRows('USER_LOGOUT')).toHaveLength(0)

    expect(await ipc(ctx.page, `window.electron.shifts.listOpen()`)).toEqual([])
  })

  test('it is closed from the Users page', async () => {
    const { page } = ctx
    await cashierLeavesShiftOpen()
    await signInAs(MANAGER)
    await page.reload()
    await startShift(page)
    await page.locator('aside').getByRole('button', { name: 'Users' }).click()
    const card = page.getByRole('region', { name: 'Shifts still open' })
    // Only the cashier's: the manager's own is closed from End Shift.
    await expect(card.getByRole('listitem')).toHaveCount(1)
    await expect(card).toContainText(CASHIER.fullName)
    await expect(card).toContainText('Rs. 800.00')

    await card.getByRole('button', { name: 'Close shift' }).click()
    const dialog = page.getByRole('dialog')
    const close = dialog.getByRole('button', { name: 'Close shift' })
    await close.click()
    await expect(dialog.getByText('Enter the cash counted in the drawer')).toBeVisible()
    await dialog.getByLabel('Cash counted').fill('750')
    await close.click()
    await expect(dialog.getByText('Enter the reason for closing this shift')).toBeVisible()
    await dialog.getByLabel('Reason').fill('Went home sick')
    await close.click()

    await expect(page.getByText('The drawer is Rs. 50.00 short.')).toBeVisible()
    await expect(card).toHaveCount(0)
    const [ended] = auditRows('SHIFT_ENDED')
    expect(JSON.parse(ended.details)).toMatchObject({
      shift_user_name: CASHIER.fullName,
      cash_difference: -50,
      notes: 'Went home sick'
    })
    expect(query(ctx.dbPath, "SELECT id FROM shifts WHERE status = 'active'")).toHaveLength(1)
  })

  test('it needs a reason and a valid count, and leaves the shift open without them', async () => {
    const shiftId = await cashierLeavesShiftOpen()
    await signInAs(MANAGER)
    const close = (args: string): Promise<unknown> =>
      ipc(ctx.page, `window.electron.shifts.closeForUser({ shiftId: '${shiftId}', ${args} })`)

    expect(ipcError(await close(`closingCash: 800, reason: '  '`))).toMatch(/reason/i)
    expect(ipcError(await close(`closingCash: -1, reason: 'left'`))).toMatch(/counted cash/i)
    expect(ipcError(await close(`closingCash: null, reason: 'left'`))).toMatch(/counted cash/i)
    // End Shift reaches the same rule: no way round the reason.
    expect(
      ipcError(
        await ipc(ctx.page, `window.electron.endShift({ shiftId: '${shiftId}', closingCash: 800 })`)
      )
    ).toMatch(/reason/i)
    expect(query(ctx.dbPath, "SELECT id FROM shifts WHERE status = 'active'")).toHaveLength(1)
  })

  test('a cashier can neither list nor close other shifts', async () => {
    const shiftId = await cashierLeavesShiftOpen()
    seedUser(ctx.dbPath, { id: 'other', username: 'other1', fullName: 'Other', pin: '8642' })
    await signInAs({ id: 'other', pin: '8642' })

    expect(ipcError(await ipc(ctx.page, `window.electron.shifts.listOpen()`))).toMatch(
      /manager or an administrator/i
    )
    expect(
      ipcError(
        await ipc(
          ctx.page,
          `window.electron.shifts.closeForUser({ shiftId: '${shiftId}', closingCash: 0, reason: 'x' })`
        )
      )
    ).toMatch(/manager or an administrator/i)
    expect(query(ctx.dbPath, "SELECT id FROM shifts WHERE status = 'active'")).toHaveLength(1)
  })

  test('your own shift is closed from End Shift, under your name, as before', async () => {
    await ipc(ctx.page, `window.electron.startShift({ openingCash: 5000 })`)
    const [own] = (await ipc(ctx.page, `window.electron.shifts.listOpen()`)) as {
      id: string
      is_own: boolean
    }[]
    expect(own.is_own).toBe(true)
    expect(
      ipcError(
        await ipc(
          ctx.page,
          `window.electron.shifts.closeForUser({ shiftId: '${own.id}', closingCash: 5000, reason: 'x' })`
        )
      )
    ).toMatch(/End Shift/)

    await ipc(ctx.page, `window.electron.endShift({ shiftId: '${own.id}', closingCash: 5000 })`)
    expect(auditRows('SHIFT_ENDED')[0].user_name).toBe(ADMIN.fullName)
    expect(auditRows('USER_LOGOUT')[0].user_name).toBe(ADMIN.fullName)
  })
})
