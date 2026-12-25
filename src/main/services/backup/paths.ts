import { app } from 'electron'
import fs from 'fs'
import path from 'path'

export const BACKUP_FILE_RE = /^pharmapos-backup-.+\.(zip|encrypted)$/

export function getBackupDir(): string {
  return path.join(app.getPath('userData'), 'backups')
}

/** Whether this computer holds any backup that is more than the stub of a failed run. */
export function hasBackupFiles(): boolean {
  const dir = getBackupDir()
  if (!fs.existsSync(dir)) return false
  return fs
    .readdirSync(dir)
    .some((name) => BACKUP_FILE_RE.test(name) && fs.statSync(path.join(dir, name)).size > 0)
}

/**
 * Unencrypted copies of the database exist only below this folder, and only
 * while a backup or a restore is running. One place, so one call can clear
 * whatever a power cut or a killed process left behind.
 */
function getWorkRoot(): string {
  return path.join(app.getPath('userData'), 'temp-restore')
}

/** A fresh private folder. The caller removes it with `removeWorkDir`. */
export function createWorkDir(): string {
  fs.mkdirSync(getWorkRoot(), { recursive: true })
  return fs.mkdtempSync(path.join(getWorkRoot(), 'work-'))
}

/** Never throws: a locked leftover must not turn a finished restore into a failed one. */
export function removeWorkDir(dir: string): void {
  try {
    // Windows virus scanners hold a new file open for a moment.
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  } catch {
    /* cleared again at exit and at the next start */
  }
}

/** Remove everything an interrupted backup or restore left behind. Never throws. */
export function clearWorkFiles(): void {
  removeWorkDir(getWorkRoot())
  try {
    const dir = getBackupDir()
    if (!fs.existsSync(dir)) return
    for (const name of fs.readdirSync(dir)) {
      // Earlier versions kept their unencrypted `.snapshot` beside the backups.
      if (/^pharmapos-backup-.+\.(snapshot|partial)$/.test(name)) {
        fs.rmSync(path.join(dir, name), { force: true })
      }
    }
  } catch {
    /* a locked leftover is cleared on the next start */
  }
}
