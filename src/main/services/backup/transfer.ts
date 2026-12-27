import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { encryptData } from './encryption'
import { writeFileSafely } from './files'
import { getBackupDir } from './paths'
import { getBackupRecoveryKey } from './recovery-key'
import { logError, logInfo } from '../logging/logger'

const digest = (data: Buffer): string => crypto.createHash('sha256').update(data).digest('hex')

/**
 * Copy a backup to a USB stick or another folder, and read it back to be sure.
 *
 * `backupPath` must already have been checked. Old unencrypted `.zip` backups are
 * encrypted on the way out: a USB stick is the easiest thing in the shop to lose.
 */
export function copyBackupToFolder(
  backupPath: string,
  folder: string
): { path: string; sameDisk: boolean } {
  if (!path.isAbsolute(folder) || !fs.statSync(folder, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error('That folder cannot be used. Choose another one.')
  }
  if (fs.realpathSync(folder) === fs.realpathSync(getBackupDir())) {
    throw new Error('The backup is already in that folder. Choose a USB drive or another folder.')
  }

  const original = fs.readFileSync(backupPath)
  const encrypted = backupPath.endsWith('.encrypted')
  const data = encrypted ? original : encryptData(original, getBackupRecoveryKey())
  const name = path.basename(backupPath).replace(/\.zip$/, '.encrypted')
  const target = path.join(folder, name)

  try {
    writeFileSafely(target, data)
    if (digest(fs.readFileSync(target)) !== digest(data)) {
      fs.rmSync(target, { force: true })
      throw new Error('The copy does not match the backup. Try another USB drive.')
    }
  } catch (error) {
    logError('Could not copy a backup', error as Error, { folder })
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOSPC') throw new Error('There is not enough space on that drive')
    if (code) throw new Error('Could not write to that folder. Check the drive and try again.')
    throw error
  }

  logInfo('Backup copied', { to: target })
  return {
    path: target,
    // The same disk fails together with the original, so the operator is told.
    sameDisk: fs.statSync(folder).dev === fs.statSync(getBackupDir()).dev
  }
}

/** Check a file the operator picked before offering to restore it. */
export function describeRestoreFile(filePath: string): {
  path: string
  name: string
  size: number
} {
  const stats = fs.statSync(filePath, { throwIfNoEntry: false })
  if (!path.isAbsolute(filePath) || !stats?.isFile() || !/\.(zip|encrypted)$/i.test(filePath)) {
    throw new Error('Choose a PharmaPOS backup file (.encrypted or .zip)')
  }
  if (stats.size === 0) throw new Error('That backup file is empty')
  return { path: filePath, name: path.basename(filePath), size: stats.size }
}
