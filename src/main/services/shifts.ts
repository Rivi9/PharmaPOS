import { getDatabase } from './database'
import { logAudit } from './audit'
import { computeShiftExpectedCash } from './sales'
import { getUserById } from './users/user-management'
import { round2 } from '../../shared/money'
import type { OpenShift } from '../../shared/shifts'

export interface ActiveShift {
  id: string
  user_id: string
  opening_cash: number
  started_at: string
}

/**
 * The caller's own open shift, or null.
 *
 * Single definition on purpose: the shift a sale is booked against must be the
 * one the server believes is open for that user. It used to arrive in the IPC
 * payload, which meant a sale could be attached to a shift that had already been
 * counted and closed — where no cash reconciliation would ever see it.
 */
export function getActiveShiftForUser(userId: string): ActiveShift | null {
  return (
    (getDatabase()
      .prepare(
        `SELECT id, user_id, opening_cash, started_at
         FROM shifts
         WHERE user_id = ? AND status = 'active'
         ORDER BY started_at DESC
         LIMIT 1`
      )
      .get(userId) as ActiveShift | undefined) ?? null
  )
}

/**
 * Listing and closing other people's shifts is for managers and administrators.
 *
 * `shifts:manage` alone cannot decide it: cashiers hold it too, to open and close
 * their own. No other permission means "someone else's shift", so this keeps the
 * rule End Shift already followed — `shifts:manage`, and not a cashier.
 */
function assertMayCloseForOthers(actorId: string): void {
  const role = getUserById(actorId)?.role
  if (role !== 'manager' && role !== 'admin') {
    throw new Error("Only a manager or an administrator can see or close someone else's shift")
  }
}

/** Every open shift, oldest first. Refused for a cashier. */
export function listOpenShifts(actorId: string): OpenShift[] {
  assertMayCloseForOthers(actorId)
  const rows = getDatabase()
    .prepare(
      // started_at is SQLite's datetime('now'): UTC, with nothing to say so. The
      // renderer would read it as local time, 5h30m early.
      `SELECT s.id, s.user_id, u.full_name AS user_name, u.is_active AS user_active,
              s.opening_cash, strftime('%Y-%m-%dT%H:%M:%SZ', s.started_at) AS started_at
       FROM shifts s JOIN users u ON u.id = s.user_id
       WHERE s.status = 'active'
       ORDER BY s.started_at`
    )
    .all() as (Omit<OpenShift, 'user_active' | 'expected_cash' | 'is_own'> & {
    user_active: number
  })[]

  return rows.map((row) => ({
    ...row,
    user_active: row.user_active === 1,
    expected_cash: computeShiftExpectedCash(row.id, row.opening_cash),
    is_own: row.user_id === actorId
  }))
}

/**
 * Close a shift against the counted cash. Every way of closing one ends here.
 *
 * A cashier may only close their own. A manager may close someone else's (they
 * hold the drawer key), but has to say why. The entry in the audit log is always
 * the person who closed it: it used to be the cashier whose shift it was, so a
 * count someone else entered read as the cashier's own.
 */
export function closeShift(params: {
  shiftId: string
  closingCash: unknown
  notes?: string
  actorId: string
  /** Refuse the actor's own shift, which has to go through End Shift. */
  othersOnly?: boolean
}): { expectedCash: number; cashDifference: number } {
  const { shiftId, actorId } = params
  const db = getDatabase()

  // Number(null) and Number('') are 0, which would record an empty drawer.
  const counted = params.closingCash
  const closing = counted === null || counted === '' ? NaN : Number(counted)
  if (!Number.isFinite(closing) || closing < 0) {
    throw new Error('Enter the counted cash before closing the shift')
  }
  const closingCash = round2(closing)
  const notes = String(params.notes ?? '').trim() || null

  const shift = db
    .prepare(
      `SELECT s.user_id, s.opening_cash, s.status, u.full_name AS user_name
       FROM shifts s JOIN users u ON s.user_id = u.id
       WHERE s.id = ?`
    )
    .get(shiftId) as
    | { user_id: string; opening_cash: number | null; status: string; user_name: string }
    | undefined

  if (!shift) throw new Error('That shift no longer exists')
  const own = shift.user_id === actorId
  if (!own || params.othersOnly) assertMayCloseForOthers(actorId)
  if (shift.status !== 'active') throw new Error('That shift has already been closed')
  if (own && params.othersOnly) throw new Error('Close your own shift from End Shift')
  if (!own && !notes) throw new Error("Enter the reason for closing someone else's shift")

  const openingCash = shift.opening_cash ?? 0
  const expectedCash = computeShiftExpectedCash(shiftId, openingCash)
  const cashDifference = round2(closingCash - expectedCash)

  const result = db
    .prepare(
      `UPDATE shifts
       SET ended_at = datetime('now'), closing_cash = ?, notes = ?, status = 'closed'
       WHERE id = ? AND status = 'active'`
    )
    .run(closingCash, notes, shiftId)

  // Lost the race with another close — say so rather than reporting success.
  if (result.changes === 0) throw new Error('That shift has already been closed')

  const cashDetails = {
    opening_cash: openingCash,
    expected_cash: expectedCash,
    closing_cash: closingCash,
    cash_difference: cashDifference,
    notes
  }
  logAudit({
    userId: actorId,
    action: 'SHIFT_ENDED',
    entityType: 'shift',
    entityId: shiftId,
    details: own
      ? cashDetails
      : { shift_user_id: shift.user_id, shift_user_name: shift.user_name, ...cashDetails }
  })

  // End Shift signs the cashier out. Closing someone else's signs nobody out.
  if (own) {
    logAudit({
      userId: actorId,
      action: 'USER_LOGOUT',
      entityType: 'user',
      entityId: actorId,
      details: { shift_id: shiftId, ...cashDetails }
    })
  }

  return { expectedCash, cashDifference }
}
