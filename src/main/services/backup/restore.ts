import fs from 'fs'
import path from 'path'
import { app } from 'electron'
import {
  BackupLockedError,
  createBackup,
  listBackups,
  openBackup,
  type BackupFile,
  type OpenedBackup
} from './database-backup'
import { copyOrLink } from './files'
import { createWorkDir, removeWorkDir } from './paths'
import {
  adoptRecoveryKey,
  getBackupRecoveryKey,
  knownRecoveryKeys,
  markRecoveryKeySeen,
  typedKeyForms
} from './recovery-key'
import { LATEST_VERSION } from '../../db/index'
import { getDatabasePath, replaceDatabase } from '../database'
import { logError, logInfo, logWarning } from '../logging/logger'

/**
 * Restore the database from a backup. `backupPath` must already have been checked
 * by the caller; it may point outside the backup folder (a USB stick).
 *
 * The caller MUST relaunch the app immediately afterwards: the live connection is
 * closed here, and continuing to run against a swapped file is what previously
 * checkpointed a stale WAL over the restored data.
 *
 * @param options.databaseDamaged the live database is known to be unusable, so
 *   do not even try to back it up
 */
export async function restoreBackup(
  backupPath: string,
  password?: string,
  options: { databaseDamaged?: boolean } = {}
): Promise<{ timestamp: string }> {
  const workDir = createWorkDir()
  try {
    // Try this machine's own keys first, so a routine restore needs no typing.
    // The typed key is what makes restoring onto replacement hardware possible.
    const ownKeys = knownRecoveryKeys()
    const typedKeys = password ? typedKeyForms(password) : []
    const backup = unlockForRestore(backupPath, ownKeys, typedKeys, workDir)

    // Validate BEFORE touching live data. The app refuses to open a database from
    // the future, so restoring one left a till that could not start at all.
    if (backup.schemaVersion > LATEST_VERSION) {
      throw new Error(
        'This backup was made by a newer version of PharmaPOS. Update PharmaPOS on this computer, then restore it again.'
      )
    }

    await safeguardCurrentDatabase(options.databaseDamaged === true, backup.key)
    replaceDatabase(backup.databasePath)

    // The restored settings carry the key as the computer that made the backup
    // protected it. Put back one that this computer can open.
    const openedByTyping = backup.key !== null && !ownKeys.includes(backup.key)
    const keyToKeep = openedByTyping ? backup.key : ownKeys[0]
    if (keyToKeep) {
      try {
        adoptRecoveryKey(keyToKeep)
        if (openedByTyping) markRecoveryKeySeen()
      } catch (error) {
        logError('Could not store the recovery key after a restore', error as Error)
      }
    }

    logInfo('Backup restored — relaunch required', { from: backupPath })
    return { timestamp: backup.timestamp }
  } finally {
    removeWorkDir(workDir)
  }
}

function unlockForRestore(
  backupPath: string,
  ownKeys: string[],
  typedKeys: string[],
  workDir: string
): OpenedBackup {
  try {
    return openBackup(backupPath, [...ownKeys, ...typedKeys], workDir)
  } catch (error) {
    if (!(error instanceof BackupLockedError)) throw error
    throw new Error(
      typedKeys.length > 0
        ? 'That recovery key does not match this backup, or the file is damaged'
        : 'This backup was made on another machine — enter its recovery key'
    )
  }
}

/**
 * Keep the current data so that the restore can be undone.
 *
 * Normally an encrypted "pre-restore" backup, listed with the others. A database
 * too damaged for that is copied aside as it is: refusing to restore because the
 * current database is broken refused exactly when a restore was needed.
 */
async function safeguardCurrentDatabase(damaged: boolean, backupKey: string | null): Promise<void> {
  if (!damaged) {
    try {
      await createBackup(currentKey() ?? backupKey ?? undefined, 'pre-restore-')
      return
    } catch (error) {
      logWarning('Could not back up the current database before the restore', {
        error: (error as Error).message
      })
    }
  }

  try {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const dir = path.join(app.getPath('userData'), 'damaged-database', stamp)
    fs.mkdirSync(dir, { recursive: true })
    const dbPath = getDatabasePath()
    for (const file of [dbPath, `${dbPath}-wal`]) {
      if (fs.existsSync(file)) copyOrLink(file, path.join(dir, path.basename(file)))
    }
    logInfo('Kept the unusable database files', { dir })
  } catch (error) {
    logError('Could not copy the current database aside before a restore', error as Error)
    throw new Error(
      'Could not keep a copy of the current database, so nothing was restored. Free some disk space and try again.'
    )
  }
}

function currentKey(): string | null {
  try {
    return getBackupRecoveryKey()
  } catch {
    return null
  }
}

/**
 * The newest backup that really can be restored on this computer, tried rather
 * than assumed. Backups from before setup was finished hold no accounts and are
 * skipped, as are ones this computer has no key for.
 */
export function findLatestRestorableBackup(): BackupFile | null {
  const keys = knownRecoveryKeys()
  for (const file of listBackups().filter((f) => f.valid)) {
    const workDir = createWorkDir()
    try {
      const backup = openBackup(file.path, keys, workDir)
      if (backup.users > 0 && backup.schemaVersion <= LATEST_VERSION) {
        return { ...file, timestamp: backup.timestamp }
      }
    } catch (error) {
      logWarning('Skipping a backup that cannot be restored', {
        path: file.path,
        error: (error as Error).message
      })
    } finally {
      removeWorkDir(workDir)
    }
  }
  return null
}
