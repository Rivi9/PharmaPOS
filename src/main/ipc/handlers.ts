import { ipcMain, type IpcMainInvokeEvent } from 'electron'
import { getDatabase, generateId } from '../services/database'
import { IPC_CHANNELS } from './channels'
import { setSession, clearSession, getSessionUser, requireSessionUser } from './session'
import { withPermission, actingUserId } from './middleware'
import bcrypt from 'bcryptjs'
import { logAudit } from '../services/audit'
import { registerPOSHandlers } from './pos-handlers'
import { registerInventoryHandlers } from './inventory-handlers'
import { registerAnalyticsHandlers } from './analytics-handlers'
import { registerBackupHandlers } from './backup-handlers'
import { registerUserHandlers } from './user-handlers'
import { registerPrinterHandlers } from './printer-handlers'
import { registerSetupHandlers } from './setup-handlers'
import { registerUpdateHandlers } from './update-handlers'
import { registerAuditHandlers } from './audit-handlers'
import { registerCustomerHandlers } from './customer-handlers'
import { computeShiftExpectedCash } from '../services/sales'
import { getUserById, assertPasswordStrength } from '../services/users/user-management'
import {
  ATTEMPTS_BEFORE_LOCK,
  clearLoginLock,
  countLoginAttempt
} from '../services/users/login-throttle'
import { setupFlagExists } from '../services/setup/first-run'
import { round2 } from '../../shared/money'

/** A `users` row as SELECT * returns it. */
interface UserRow {
  id: string
  username: string
  password_hash: string
  full_name: string
  role: 'admin' | 'manager' | 'cashier'
  pin_code: string | null
  is_active: number
  failed_attempts: number | null
  locked_until: string | null
  created_at: string
  updated_at: string
}

/** What login hands the renderer: never the password hash or the PIN hash. */
function toSafeUser(user: UserRow): Omit<UserRow, 'password_hash' | 'pin_code'> & {
  pin_set: boolean
} {
  const rest: Partial<UserRow> = { ...user }
  delete rest.password_hash
  delete rest.pin_code
  return {
    ...(rest as Omit<UserRow, 'password_hash' | 'pin_code'>),
    pin_set: Boolean(user.pin_code)
  }
}

/**
 * Readable before anyone signs in. The login and setup screens show none of
 * these, but the renderer loads its settings once, at start-up, and keeps them:
 * leave out the VAT rate and the till works out 0% VAT until Settings is opened.
 * None of it is secret: it is on every receipt, or on the till's own screen.
 */
const STARTUP_SETTINGS: readonly string[] = [
  'business_name',
  'business_address',
  'business_phone',
  'vat_rate',
  'currency_symbol',
  'receipt_footer',
  'card_payment_enabled',
  'printer_width'
]

export function registerIpcHandlers(): void {
  // Register POS handlers
  registerPOSHandlers()

  // Register Inventory handlers
  registerInventoryHandlers()

  // Register Analytics handlers
  registerAnalyticsHandlers()

  // Register AI handlers

  // Register Backup handlers
  registerBackupHandlers()

  // Register User handlers
  registerUserHandlers()

  // Register Printer handlers
  registerPrinterHandlers()

  // Register Setup handlers
  registerSetupHandlers()

  // Register Update handlers
  registerUpdateHandlers()

  // Register Audit handlers
  registerAuditHandlers()

  // Register Customer handlers
  registerCustomerHandlers()

  // Get all users (for login dropdown)
  ipcMain.handle(IPC_CHANNELS.AUTH_GET_USERS, () => {
    const db = getDatabase()
    const users = db
      .prepare(
        `
      SELECT id, username, full_name, role, is_active
      FROM users
      WHERE is_active = 1
    `
      )
      .all()
    return users
  })

  /**
   * The answer to a login attempt against a locked account. `lockedUntil` (ISO)
   * is what the login screen counts down from: the message alone was built once
   * from the remaining seconds, so "Try again in 27 seconds" sat frozen on the
   * screen until the next tap. `error` stays for any caller that only shows text.
   */
  const lockedOut = (
    lockedUntil: string
  ): { success: false; error: string; lockedUntil: string } => {
    const seconds = Math.max(1, Math.ceil((new Date(lockedUntil).getTime() - Date.now()) / 1000))
    return {
      success: false,
      error:
        seconds > 60
          ? `Too many failed attempts. Try again in ${Math.ceil(seconds / 60)} minutes.`
          : `Too many failed attempts. Try again in ${seconds} seconds.`,
      lockedUntil
    }
  }

  // Login with PIN or password
  ipcMain.handle(IPC_CHANNELS.AUTH_LOGIN, async (event, { userId, pin, password }) => {
    const db = getDatabase()
    const user = db.prepare('SELECT * FROM users WHERE id = ? AND is_active = 1').get(userId) as
      | UserRow
      | undefined

    if (!user) {
      return { success: false, error: 'User not found' }
    }

    // Counted before the compare, not after it — see countLoginAttempt.
    const attempt = countLoginAttempt(user.id)
    if (!attempt.allowed) return lockedOut(attempt.lockedUntil)

    // PIN is always bcrypt-compared. The old fallback branch did a plain `===`
    // against the stored column when it did not look like a hash — non
    // constant-time, and it would have accepted an unhashed PIN outright.
    if (pin && user.pin_code) {
      const pinValid = await bcrypt.compare(pin, user.pin_code)
      if (pinValid) {
        const safeUser = toSafeUser(user)
        const activeShift = db
          .prepare(
            `SELECT opening_cash FROM shifts WHERE user_id = ? AND status = 'active' ORDER BY started_at DESC LIMIT 1`
          )
          .get(user.id) as { opening_cash: number } | undefined
        logAudit({
          userId: user.id,
          userName: user.full_name,
          action: 'USER_LOGIN',
          entityType: 'user',
          entityId: user.id,
          details: activeShift ? { opening_cash: activeShift.opening_cash } : undefined
        })
        clearLoginLock(user.id)
        setSession(event, {
          id: user.id,
          username: user.username,
          fullName: user.full_name,
          role: user.role
        })
        return { success: true, user: safeUser }
      }
    }

    // Check password
    if (password) {
      const valid = await bcrypt.compare(password, user.password_hash)
      if (valid) {
        const safeUser = toSafeUser(user)
        const activeShift = db
          .prepare(
            `SELECT opening_cash FROM shifts WHERE user_id = ? AND status = 'active' ORDER BY started_at DESC LIMIT 1`
          )
          .get(user.id) as { opening_cash: number } | undefined
        logAudit({
          userId: user.id,
          userName: user.full_name,
          action: 'USER_LOGIN',
          entityType: 'user',
          entityId: user.id,
          details: activeShift ? { opening_cash: activeShift.opening_cash } : undefined
        })
        clearLoginLock(user.id)
        setSession(event, {
          id: user.id,
          username: user.username,
          fullName: user.full_name,
          role: user.role
        })
        return { success: true, user: safeUser }
      }
    }

    const { attempts, lockedUntil } = attempt
    logAudit({
      userId: user.id,
      userName: user.full_name,
      action: lockedUntil ? 'USER_LOCKED_OUT' : 'USER_LOGIN_FAILED',
      entityType: 'user',
      entityId: user.id,
      details: { method: pin ? 'pin' : 'password', attempts, locked_until: lockedUntil }
    })

    // The attempt that trips the lock says so straight away. Answering it with
    // a plain "Invalid credentials" left the cashier keying a fourth PIN only
    // to learn then that the account had been locked all along.
    if (lockedUntil) return lockedOut(lockedUntil)
    const remaining = ATTEMPTS_BEFORE_LOCK - attempts
    return {
      success: false,
      error:
        remaining > 0
          ? 'Invalid credentials'
          : 'Invalid credentials. The account will be locked after further attempts.'
    }
  })

  /**
   * Who this renderer is signed in as, according to the main process.
   *
   * A reload — Ctrl+R, and the default Electron menu is still installed — wiped
   * the renderer's auth store and dropped the cashier back to the login screen
   * mid-sale (L7). The main-process session is keyed to the webContents, which a
   * reload does not destroy, so it is still valid: the renderer can simply ask.
   *
   * Not a privilege escalation — it answers only for the caller's own session,
   * and returns the same fields login already returned.
   */
  ipcMain.handle(IPC_CHANNELS.AUTH_CURRENT_USER, (event) => {
    const session = getSessionUser(event)
    if (!session) return null
    // Re-read from the database so a deactivation or role change since login is
    // reflected, rather than trusting the cached session blindly.
    const user = getUserById(session.id)
    if (!user || !user.isActive) {
      clearSession(event)
      return null
    }
    return {
      id: user.id,
      username: user.username,
      full_name: user.fullName,
      role: user.role
    }
  })

  ipcMain.handle(IPC_CHANNELS.AUTH_LOGOUT, (event) => {
    const session = getSessionUser(event)
    if (session) {
      logAudit({
        userId: session.id,
        userName: session.fullName,
        action: 'USER_LOGOUT',
        entityType: 'user',
        entityId: session.id
      })
    }
    clearSession(event)
    return { success: true }
  })

  /**
   * First-run bootstrap only. This channel used to accept any role and create an
   * admin at any time with no permission check — one console call was enough to
   * mint an administrator. It now refuses once any user exists.
   *
   * It is the login screen's recovery path for an install whose wizard finished
   * but which has no accounts, so it is also refused while the wizard itself has
   * not run — that case belongs to `setup:initialize`.
   */
  ipcMain.handle(
    IPC_CHANNELS.AUTH_CREATE_USER,
    async (_event, { username, password, fullName, pin }) => {
      const db = getDatabase()
      const countUsers = (): number =>
        (db.prepare('SELECT COUNT(*) as count FROM users').get() as { count: number }).count
      if (countUsers() > 0) {
        return { success: false, error: 'Setup has already been completed' }
      }
      if (!setupFlagExists()) {
        return { success: false, error: 'Complete the setup wizard first' }
      }
      try {
        assertPasswordStrength(password, username)
      } catch (error) {
        return { success: false, error: (error as Error).message }
      }

      const id = generateId()
      const passwordHash = await bcrypt.hash(password, 10)
      const pinHash = pin ? await bcrypt.hash(pin, 10) : null

      try {
        // Counted again, in the same transaction as the insert: the hashing above
        // yields to the event loop, so two calls could both pass the first check
        // and each create an administrator.
        db.transaction(() => {
          if (countUsers() > 0) throw new Error('Setup has already been completed')
          db.prepare(
            // created_at/updated_at are NOT NULL with no default. They were left
            // out, so this recovery path failed on every install that reached it.
            `INSERT INTO users (id, username, password_hash, full_name, role, pin_code, created_at, updated_at)
             VALUES (?, ?, ?, ?, 'admin', ?, datetime('now'), datetime('now'))`
          ).run(id, username, passwordHash, fullName, pinHash)
        })()

        logAudit({
          userId: id,
          userName: fullName,
          action: 'USER_CREATED',
          entityType: 'user',
          entityId: id,
          details: { bootstrap: true, role: 'admin' }
        })
        return { success: true, id }
      } catch (error: unknown) {
        return { success: false, error: error instanceof Error ? error.message : String(error) }
      }
    }
  )

  /**
   * Settings writes are permission-gated and whitelisted.
   *
   * This channel had no check at all: `setSetting('vat_rate','0')` from any
   * renderer context changed the tax on every subsequent sale immediately,
   * because the live cart reads the value.
   */
  const WRITABLE_SETTINGS = new Set([
    ...STARTUP_SETTINGS,
    'display_port',
    'display_baud_rate',
    'backup_enabled',
    'backup_frequency',
    'backup_time',
    'auto_update_enabled'
  ])

  ipcMain.handle(IPC_CHANNELS.SETTINGS_SET, async (event, { key, value }) => {
    return withPermission(event, 'settings:update', () => {
      if (!WRITABLE_SETTINGS.has(key)) {
        throw new Error(`"${key}" is not a writable setting`)
      }
      if (key === 'vat_rate') {
        const rate = parseFloat(value)
        if (!Number.isFinite(rate) || rate < 0 || rate > 100) {
          throw new Error('VAT rate must be between 0 and 100')
        }
      }

      const previous = (
        getDatabase().prepare('SELECT value FROM settings WHERE key = ?').get(key) as
          | { value: string }
          | undefined
      )?.value

      writeSetting(key, value)

      logAudit({
        userId: actingUserId(event),
        action: 'SETTINGS_UPDATED',
        entityType: 'setting',
        entityId: key,
        details: { from: previous ?? null, to: value }
      })
      return { success: true }
    })
  })

  function writeSetting(key: string, value: string): void {
    const db = getDatabase()
    db.prepare(
      `
      INSERT INTO settings (key, value, updated_at)
      VALUES (?, ?, datetime('now'))
      ON CONFLICT(key) DO UPDATE SET value = ?, updated_at = datetime('now')
    `
    ).run(key, value, value)
  }

  /**
   * The settings a renderer may read: the start-up set for anyone, the rest of
   * the settable ones once signed in, and nothing else ever.
   *
   * Both read channels used to answer anyone with any row, and the table also
   * holds the protected backup key and the Drive token. This is a list of what
   * may be read, not of what may not, so a secret added later stays in the main
   * process without anyone having to remember it here.
   */
  const canReadSetting = (event: IpcMainInvokeEvent, key: string): boolean =>
    STARTUP_SETTINGS.includes(key) || (getSessionUser(event) !== null && WRITABLE_SETTINGS.has(key))

  // Get one setting
  ipcMain.handle(IPC_CHANNELS.SETTINGS_GET, (event, key: string) => {
    if (!canReadSetting(event, key)) {
      requireSessionUser(event)
      throw new Error(`"${key}" cannot be read`)
    }
    const row = getDatabase().prepare('SELECT value FROM settings WHERE key = ?').get(key) as
      | { value: string | null }
      | undefined
    return row?.value || null
  })

  // Get all settings
  ipcMain.handle(IPC_CHANNELS.SETTINGS_GET_ALL, (event) => {
    const rows = getDatabase().prepare('SELECT key, value FROM settings').all() as {
      key: string
      value: string | null
    }[]
    return Object.fromEntries(
      rows.filter((r) => canReadSetting(event, r.key)).map((r) => [r.key, r.value])
    )
  })

  // Start shift.
  // The user id comes from the main-process session, never the payload: it used
  // to be possible to open a shift in another cashier's name.
  ipcMain.handle(IPC_CHANNELS.SHIFT_START, (event, { openingCash }) => {
    return withPermission(event, 'shifts:manage', () => {
      const db = getDatabase()
      const userId = actingUserId(event)

      const opening = Number(openingCash)
      if (!Number.isFinite(opening) || opening < 0) {
        throw new Error('Enter a valid opening float')
      }

      // One active shift per user. Without this a second Start Shift left the
      // first one open forever, and every later sale landed on whichever the
      // "active" lookup happened to return.
      const existing = db
        .prepare("SELECT id FROM shifts WHERE user_id = ? AND status = 'active' LIMIT 1")
        .get(userId) as { id: string } | undefined
      if (existing) {
        throw new Error('You already have a shift open. End it before starting another.')
      }

      const id = generateId()
      db.prepare(
        `
      INSERT INTO shifts (id, user_id, opening_cash, status, started_at)
      VALUES (?, ?, ?, 'active', datetime('now'))
    `
      ).run(id, userId, round2(opening))

      const user = db.prepare('SELECT id, full_name FROM users WHERE id = ?').get(userId) as
        | { id: string; full_name: string }
        | undefined

      logAudit({
        userId,
        userName: user?.full_name,
        action: 'SHIFT_STARTED',
        entityType: 'shift',
        entityId: id,
        details: { opening_cash: round2(opening) }
      })

      return { success: true, shiftId: id }
    })
  })

  // End shift.
  // Previously any renderer could close any shift: the handler took `shiftId`
  // verbatim, had no permission check, no ownership check and no status check,
  // so `endShift({shiftId: <someone else's>, closingCash: 0})` closed another
  // cashier's shift and rewrote their cash figure — and re-closing an already
  // reconciled shift silently overwrote `closing_cash` and `ended_at` again.
  // It also returned `{success:true}` when `shiftId` matched nothing at all.
  ipcMain.handle(IPC_CHANNELS.SHIFT_END, (event, { shiftId, closingCash, notes }) => {
    return withPermission(event, 'shifts:manage', () => {
      const db = getDatabase()
      const actor = actingUserId(event)

      const closing = Number(closingCash)
      if (!Number.isFinite(closing) || closing < 0) {
        throw new Error('Enter the counted cash before closing the shift')
      }

      const shift = db
        .prepare(
          `
        SELECT s.id, s.user_id, s.opening_cash, s.status, u.full_name as user_name
        FROM shifts s
        JOIN users u ON s.user_id = u.id
        WHERE s.id = ?
      `
        )
        .get(shiftId) as
        | {
            id: string
            user_id: string
            opening_cash: number
            status: string
            user_name: string
          }
        | undefined

      if (!shift) throw new Error('That shift no longer exists')
      if (shift.status !== 'active') throw new Error('That shift has already been closed')

      // A manager may close someone else's shift (they hold the drawer key);
      // a cashier may only close their own.
      if (shift.user_id !== actor) {
        const actorUser = getUserById(actor)
        const role = actorUser?.role as 'admin' | 'manager' | 'cashier' | undefined
        if (!role || role === 'cashier') {
          throw new Error('You can only close your own shift')
        }
      }

      const openingCash = shift.opening_cash ?? 0
      const expectedCash = computeShiftExpectedCash(shiftId, openingCash)
      const cashDifference = round2(closing - expectedCash)

      const result = db
        .prepare(
          `
      UPDATE shifts
      SET ended_at = datetime('now'), closing_cash = ?, notes = ?, status = 'closed'
      WHERE id = ? AND status = 'active'
    `
        )
        .run(round2(closing), notes || null, shiftId)

      // Lost the race with another close — say so rather than reporting success.
      if (result.changes === 0) throw new Error('That shift has already been closed')

      const cashDetails = {
        opening_cash: openingCash,
        expected_cash: expectedCash,
        closing_cash: closingCash,
        cash_difference: cashDifference,
        notes: notes || null
      }

      logAudit({
        userId: shift.user_id,
        userName: shift.user_name,
        action: 'SHIFT_ENDED',
        entityType: 'shift',
        entityId: shiftId,
        details: cashDetails
      })

      logAudit({
        userId: shift.user_id,
        userName: shift.user_name,
        action: 'USER_LOGOUT',
        entityType: 'user',
        entityId: shift.user_id,
        details: { shift_id: shiftId, ...cashDetails }
      })

      return { success: true, expectedCash, cashDifference }
    })
  })

  // The caller's own active shift. The userId argument is ignored — it let one
  // renderer read another cashier's open drawer figures.
  ipcMain.handle(IPC_CHANNELS.SHIFT_GET_ACTIVE, (event) => {
    const db = getDatabase()
    const userId = actingUserId(event)
    const shift = db
      .prepare(
        `
      SELECT s.*, u.full_name as user_name FROM shifts s
      JOIN users u ON s.user_id = u.id
      WHERE s.user_id = ? AND s.status = 'active'
      ORDER BY s.started_at DESC LIMIT 1
    `
      )
      .get(userId)

    return shift || null
  })
}
