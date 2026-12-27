import { getDatabase } from '../database'

/** Failed attempts allowed before the first lock. */
export const ATTEMPTS_BEFORE_LOCK = 3

/**
 * Escalating lockout. A 4-digit PIN is only 10,000 candidates, so without a
 * throttle the entire space could be walked from the login screen — and
 * because failures were never audited, it would leave no trace at all.
 */
function lockoutFor(attempts: number): number {
  if (attempts >= 8) return 15 * 60_000
  if (attempts >= 5) return 2 * 60_000
  if (attempts >= ATTEMPTS_BEFORE_LOCK) return 30_000
  return 0
}

export type LoginAttempt =
  /** Refused without a compare: the account is locked until then (ISO). */
  | { allowed: false; lockedUntil: string }
  /** Counted. `lockedUntil` is the lock that stands if this attempt fails. */
  | { allowed: true; attempts: number; lockedUntil: string | null }

/**
 * Count a login attempt, before its PIN or password is compared.
 *
 * The count used to be read before the slow bcrypt compare and written after it,
 * so attempts sent together all read the same number and counted as one: thirty
 * wrong PINs at once left the counter at 1. Every attempt is now assumed to fail
 * until `clearLoginLock` says otherwise, and the check, the count and the lock
 * are one transaction. The third attempt of a burst sets the lock and the rest
 * never reach a compare.
 */
export function countLoginAttempt(userId: string): LoginAttempt {
  const db = getDatabase()
  return db
    .transaction((): LoginAttempt => {
      const row = db
        .prepare('SELECT failed_attempts, locked_until FROM users WHERE id = ?')
        .get(userId) as { failed_attempts: number | null; locked_until: string | null }

      if (row.locked_until && new Date(row.locked_until).getTime() > Date.now()) {
        return { allowed: false, lockedUntil: row.locked_until }
      }

      const attempts = (row.failed_attempts ?? 0) + 1
      const lockMs = lockoutFor(attempts)
      const lockedUntil = lockMs > 0 ? new Date(Date.now() + lockMs).toISOString() : null
      db.prepare('UPDATE users SET failed_attempts = ?, locked_until = ? WHERE id = ?').run(
        attempts,
        lockedUntil,
        userId
      )
      return { allowed: true, attempts, lockedUntil }
    })
    .immediate()
}

/** After a correct login, or when an admin sets a new PIN or password. */
export function clearLoginLock(userId: string): void {
  getDatabase()
    .prepare('UPDATE users SET failed_attempts = 0, locked_until = NULL WHERE id = ?')
    .run(userId)
}
