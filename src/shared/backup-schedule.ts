import { localDateString } from './dates'

/**
 * When a backup is due, and when the lack of one is worth a warning.
 *
 * Pure date logic shared by the scheduler and the header warning.
 */

export interface BackupSchedule {
  frequency: string
  hour: number
  minute: number
}

/** The most recent moment, at or before `now`, at which a backup was scheduled. */
export function lastScheduledRun(schedule: BackupSchedule, now: Date): Date {
  const run = new Date(now)
  run.setHours(schedule.hour, schedule.minute, 0, 0)

  if (schedule.frequency === 'monthly') {
    run.setDate(1)
    if (run > now) run.setMonth(run.getMonth() - 1)
    return run
  }
  if (schedule.frequency === 'weekly') {
    run.setDate(run.getDate() - run.getDay())
    if (run > now) run.setDate(run.getDate() - 7)
    return run
  }
  if (run > now) run.setDate(run.getDate() - 1)
  return run
}

/**
 * Whether the last scheduled backup never happened.
 *
 * Local calendar dates are compared, not elapsed hours. Requiring a full 24
 * hours skipped days: a till backed up by catch-up at 09:10 and opened at 09:00
 * the next morning was "only" 23h50m old, so that day got no backup at all.
 *
 * A last backup dated in the future means the clock was wrong when it was taken
 * (or is wrong now). Believing it would switch backups off until that date.
 */
export function isBackupMissed(
  lastBackup: string | null | undefined,
  schedule: BackupSchedule,
  now: Date = new Date()
): boolean {
  if (!lastBackup) return true
  const last = new Date(lastBackup)
  if (Number.isNaN(last.getTime())) return true

  const lastDate = localDateString(last)
  if (lastDate > localDateString(now)) return true
  return lastDate < localDateString(lastScheduledRun(schedule, now))
}

const STALE_AFTER_MS = 48 * 60 * 60 * 1000

/** What the header should warn about, or null when backups are healthy. */
export function backupProblem(
  status: { lastBackup: string | null; lastError: string | null },
  now: Date = new Date()
): 'failed' | 'stale' | null {
  if (status.lastError) return 'failed'
  const last = status.lastBackup ? new Date(status.lastBackup).getTime() : NaN
  // Either direction: a date far in the future says nothing about a good backup.
  if (Number.isNaN(last) || Math.abs(now.getTime() - last) > STALE_AFTER_MS) return 'stale'
  return null
}
