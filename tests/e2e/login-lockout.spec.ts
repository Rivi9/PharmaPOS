import { test, expect, type Page } from '@playwright/test'
import { launchApp, ipc, type LaunchedApp } from './helpers/app'
import { ADMIN, completeSetup } from './helpers/flows'
import { query, seedUser, setLockedUntil } from './helpers/seed'

let ctx: LaunchedApp

const CASHIER = { id: 'e2e-cashier', username: 'cashier1', fullName: 'Kamal Cashier', pin: '2468' }

test.beforeEach(async () => {
  ctx = await launchApp()
  await completeSetup(ctx.page)
  seedUser(ctx.dbPath, CASHIER)
  // The tile list is read once on mount.
  await ctx.page.reload()
  await expect(ctx.page.getByText(CASHIER.fullName)).toBeVisible({ timeout: 20_000 })
})

test.afterEach(async () => {
  await ctx?.close()
})

const lockout = (page: Page): ReturnType<Page['getByTestId']> => page.getByTestId('login-lockout')

/** Seconds left as the lockout banner currently shows them ("27 seconds" or "1:05"). */
async function secondsShown(page: Page): Promise<number> {
  const text = (await lockout(page).textContent()) ?? ''
  const mmss = text.match(/Try again in (\d+):(\d{2})/)
  if (mmss) return Number(mmss[1]) * 60 + Number(mmss[2])
  const secs = text.match(/Try again in (\d+) seconds?/)
  if (!secs) throw new Error(`no countdown in: ${JSON.stringify(text)}`)
  return Number(secs[1])
}

const failedAttempts = (): number =>
  query<{ failed_attempts: number }>(
    ctx.dbPath,
    'SELECT failed_attempts FROM users WHERE id = ?',
    CASHIER.id
  )[0].failed_attempts

async function enterPin(page: Page, pin: string): Promise<void> {
  for (const digit of pin) {
    await page.getByRole('button', { name: digit, exact: true }).click()
  }
  await page.getByRole('button', { name: /^Login$/ }).click()
}

/**
 * The lockout message was built once in the main process from the seconds
 * remaining, so "Try again in 27 seconds" sat frozen on screen; and the attempt
 * that tripped the lock answered only "Invalid credentials", so the cashier
 * found out on the next try.
 */
test.describe('login lockout', () => {
  test('the locking attempt shows a live countdown and disables the PIN pad, for that user only', async () => {
    const { page } = ctx
    await page.getByText(CASHIER.fullName).click()

    // One attempt at a time: wait for each failure to land before the next.
    for (const n of [1, 2]) {
      await enterPin(page, '1111')
      await expect.poll(() => failedAttempts()).toBe(n)
      await expect(page.getByText(/Invalid credentials/)).toBeVisible()
    }
    await enterPin(page, '1111')

    // The third failure itself reports the lock.
    await expect(lockout(page)).toBeVisible()
    const first = await secondsShown(page)
    expect(first).toBeGreaterThan(25)
    expect(first).toBeLessThanOrEqual(30)

    // The keys are disabled, not merely ignored.
    await expect(page.getByRole('button', { name: '5', exact: true })).toBeDisabled()
    await expect(page.getByRole('button', { name: /^Login$/ })).toBeDisabled()

    // It counts down.
    await expect.poll(() => secondsShown(page), { timeout: 5_000 }).toBeLessThan(first)

    // Another user's tile is not locked by the cashier's lockout…
    await page.getByRole('button', { name: /Back/ }).click()
    await page.getByText(ADMIN.fullName).first().click()
    await expect(lockout(page)).toHaveCount(0)
    await expect(page.getByRole('button', { name: '5', exact: true })).toBeEnabled()

    // …and going back to the cashier still shows theirs.
    await page.getByRole('button', { name: /Back/ }).click()
    await page.getByText(CASHIER.fullName).click()
    await expect(lockout(page)).toBeVisible()
    await expect(page.getByRole('button', { name: '5', exact: true })).toBeDisabled()
  })

  test('password login re-enables when the lock runs out', async () => {
    const { page } = ctx
    // A lock a few seconds out rather than walking three failures and waiting
    // the full 30 s.
    setLockedUntil(ctx.dbPath, ADMIN.username, new Date(Date.now() + 4_000))

    await page.getByText(ADMIN.fullName).first().click()
    await page.getByRole('button', { name: /Use Password/i }).click()
    const password = page.locator('input[type="password"]')
    await password.waitFor({ state: 'visible' })
    const loginButton = page.getByRole('button', { name: /^Login$/ })

    // Even the right password is refused while locked; the reply carries the lock.
    await password.fill(ADMIN.password)
    await loginButton.click()
    await expect(lockout(page)).toBeVisible()
    const first = await secondsShown(page)
    expect(first).toBeLessThanOrEqual(4)

    await password.fill(ADMIN.password)
    await expect(loginButton).toBeDisabled()
    await expect.poll(() => secondsShown(page), { timeout: 3_000 }).toBeLessThan(first)

    // At zero the banner goes and Login comes back.
    await expect(lockout(page)).toHaveCount(0, { timeout: 6_000 })
    await expect(loginButton).toBeEnabled()
    await loginButton.click()
    await expect(page.getByText(/Opening Cash/i)).toBeVisible({ timeout: 20_000 })
  })
})

interface LoginAnswer {
  success: boolean
  error?: string
  lockedUntil?: string
}

/** Log in as the cashier with each PIN, all sent at the same time. */
async function attemptPins(pins: string[]): Promise<LoginAnswer[]> {
  return ctx.page.evaluate(
    ({ userId, list }) => Promise.all(list.map((pin) => window.electron.login({ userId, pin }))),
    { userId: CASHIER.id, list: pins }
  )
}

const lockState = (): { failed_attempts: number; locked_until: string | null } =>
  query<{ failed_attempts: number; locked_until: string | null }>(
    ctx.dbPath,
    'SELECT failed_attempts, locked_until FROM users WHERE id = ?',
    CASHIER.id
  )[0]

const auditCount = (action: string): number =>
  query(
    ctx.dbPath,
    'SELECT id FROM audit_log WHERE action = ? AND entity_id = ?',
    action,
    CASHIER.id
  ).length

/**
 * The failure count was read before the slow bcrypt compare and written after
 * it, so attempts sent together all read 0 and all wrote 1: any number of PINs
 * could be tried for the price of one.
 */
test.describe('attempts sent at the same time', () => {
  test('are each counted, and only three PINs are ever compared', async () => {
    const answers = await attemptPins(Array.from({ length: 30 }, () => '1111'))

    expect(answers.filter((a) => a.success)).toHaveLength(0)
    expect(lockState().failed_attempts).toBe(3)
    expect(new Date(lockState().locked_until ?? 0).getTime()).toBeGreaterThan(Date.now())
    // The locking attempt and the 27 refused after it all carry the unlock time.
    expect(answers.filter((a) => a.lockedUntil)).toHaveLength(28)
    expect(auditCount('USER_LOGIN_FAILED')).toBe(2)
    expect(auditCount('USER_LOCKED_OUT')).toBe(1)
  })

  test('the right PIN hidden among wrong ones is refused once the account locks', async () => {
    const answers = await attemptPins(['1111', '2222', '3333', '4444', CASHIER.pin])
    expect(answers.map((a) => a.success)).toEqual([false, false, false, false, false])
    expect(auditCount('USER_LOGIN')).toBe(0)
  })

  test('the right PIN on the attempt that would lock signs in and clears the count', async () => {
    for (const pin of ['1111', '2222']) await attemptPins([pin])
    expect(lockState().failed_attempts).toBe(2)

    const [answer] = await attemptPins([CASHIER.pin])
    expect(answer).toMatchObject({ success: true })
    expect(lockState()).toEqual({ failed_attempts: 0, locked_until: null })
    expect(auditCount('USER_LOCKED_OUT')).toBe(0)
  })
})

/** The admin reset the PIN, and the cashier was still told to wait 15 minutes. */
test.describe('an admin reset lifts the lockout', () => {
  /** Lock the cashier for 15 minutes, then sign this renderer in as the admin. */
  async function lockCashierAndSignInAsAdmin(): Promise<void> {
    setLockedUntil(ctx.dbPath, CASHIER.username, new Date(Date.now() + 15 * 60_000))
    const [admin] = query<{ id: string }>(
      ctx.dbPath,
      'SELECT id FROM users WHERE username = ?',
      ADMIN.username
    )
    expect(
      await ipc(
        ctx.page,
        `window.electron.login({ userId: '${admin.id}', password: '${ADMIN.password}' })`
      )
    ).toMatchObject({ success: true })
  }

  test('a new PIN works straight away', async () => {
    await lockCashierAndSignInAsAdmin()
    expect(
      await ipc(ctx.page, `window.electron.users.update('', '${CASHIER.id}', { pin_code: '9753' })`)
    ).toBe('OK')
    expect(lockState()).toEqual({ failed_attempts: 0, locked_until: null })
    expect((await attemptPins(['9753']))[0]).toMatchObject({ success: true })
  })

  test('a new password works straight away', async () => {
    await lockCashierAndSignInAsAdmin()
    expect(
      await ipc(
        ctx.page,
        `window.electron.users.changePassword('', '${CASHIER.id}', 'brandnewpass1')`
      )
    ).toBe('OK')
    expect(
      await ipc(
        ctx.page,
        `window.electron.login({ userId: '${CASHIER.id}', password: 'brandnewpass1' })`
      )
    ).toMatchObject({ success: true })
  })

  test('an edit that leaves the PIN and password alone does not', async () => {
    await lockCashierAndSignInAsAdmin()
    await ipc(
      ctx.page,
      `window.electron.users.update('', '${CASHIER.id}', { full_name: 'Kamal C.' })`
    )
    expect(lockState().locked_until).not.toBeNull()
  })
})
