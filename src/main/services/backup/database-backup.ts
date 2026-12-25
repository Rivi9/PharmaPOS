import fs from 'fs'
import path from 'path'
import { app } from 'electron'
import { readArchiveEntry, writeArchive } from './archive'
import { encryptData, decryptData } from './encryption'
import { flushToDisk, replaceFile } from './files'
import { BACKUP_FILE_RE, createWorkDir, getBackupDir, removeWorkDir } from './paths'
import { getBackupRecoveryKey } from './recovery-key'
import { verifySqliteFile, type DatabaseFileInfo } from './sqlite-file'
import { getDatabase } from '../database'
import { logError, logInfo } from '../logging/logger'

export { getBackupDir }

export interface BackupMetadata {
  version: string
  timestamp: string
  database_size: number
  app_version: string
}

/** Name the database is stored under *inside* the archive. */
const ARCHIVE_DB_NAME = 'database.db'
/** Older archives used the same name, so both read paths are identical. */
const LEGACY_ARCHIVE_DB_NAMES = [ARCHIVE_DB_NAME, 'pharmapos.db']
const ARCHIVE_METADATA_NAME = 'metadata.json'

/**
 * Reject any path that did not come from our own backup directory. Renderer-supplied
 * paths reach delete/restore, so containment is checked here rather than at each call site.
 */
export function assertInsideBackupDir(candidate: string): string {
  const dir = getBackupDir()
  const resolved = path.resolve(candidate)
  const rel = path.relative(dir, resolved)
  if (rel.startsWith('..') || path.isAbsolute(rel) || rel.includes(path.sep)) {
    throw new Error('Refusing to operate on a path outside the backup directory')
  }
  if (!BACKUP_FILE_RE.test(path.basename(resolved))) {
    throw new Error('Not a PharmaPOS backup file')
  }
  return resolved
}

/**
 * Take a transactionally consistent copy of the live database.
 *
 * A plain file copy is unsafe in WAL mode: committed pages may still live in
 * `-wal` and the copy can be internally inconsistent. `VACUUM INTO` produces a
 * complete, checkpointed snapshot while the database stays open.
 */
function snapshotDatabase(targetPath: string): void {
  getDatabase().prepare('VACUUM INTO ?').run(targetPath)
}

/**
 * Create a backup of the database.
 *
 * The finished file is opened again exactly the way a restore opens it, and only
 * gets its real name once that has worked. Until this check existed, every
 * backup ever made reported success and none of them could be restored.
 */
export async function createBackup(password?: string, label = ''): Promise<string> {
  const backupDir = getBackupDir()
  const timestamp = new Date().toISOString()
  const backupName = `pharmapos-backup-${label}${timestamp.replace(/[:.]/g, '-')}`
  const finalPath = path.join(backupDir, `${backupName}.encrypted`)
  const partialPath = `${finalPath}.partial`

  fs.mkdirSync(backupDir, { recursive: true })
  const workDir = createWorkDir()

  try {
    // Encryption is not optional. The archive contains the full customers table
    // (name, phone, address, date of birth), every line item linking a named
    // customer to the medicines dispensed to them, and the users table with
    // password and PIN hashes. An unencrypted copy of that used to sit in
    // %APPDATA% and get uploaded to Google Drive as-is.
    const key = password || getBackupRecoveryKey()

    const snapshotPath = path.join(workDir, 'snapshot.db')
    snapshotDatabase(snapshotPath)

    const metadata: BackupMetadata = {
      version: '1.0',
      timestamp,
      database_size: fs.statSync(snapshotPath).size,
      app_version: app.getVersion()
    }
    const metadataPath = path.join(workDir, 'snapshot.json')
    fs.writeFileSync(metadataPath, JSON.stringify(metadata, null, 2))

    const zipPath = path.join(workDir, 'snapshot.zip')
    await writeArchive(zipPath, [
      { path: snapshotPath, name: ARCHIVE_DB_NAME },
      { path: metadataPath, name: ARCHIVE_METADATA_NAME }
    ])
    fs.writeFileSync(partialPath, encryptData(fs.readFileSync(zipPath), key))
    flushToDisk(partialPath)

    openBackup(partialPath, [key], workDir)
    replaceFile(partialPath, finalPath)

    logInfo('Backup created', { path: finalPath, bytes: metadata.database_size })
    return finalPath
  } catch (error) {
    fs.rmSync(partialPath, { force: true })
    logError('Backup failed', error as Error)
    throw error
  } finally {
    // Holds the unencrypted snapshot — it must not survive.
    removeWorkDir(workDir)
  }
}

/** None of the keys offered opens the backup. */
export class BackupLockedError extends Error {}

export interface OpenedBackup extends DatabaseFileInfo {
  /** The verified, unencrypted database, inside the caller's work folder. */
  databasePath: string
  /** The key that opened it, or null for a backup that was never encrypted. */
  key: string | null
  timestamp: string
}

/**
 * Decrypt a backup into `workDir` and prove that its database is sound.
 *
 * The only thing needed from the archive is the database. `metadata.json` is
 * read when it can be, for the date, but no backup is refused for lacking it.
 */
export function openBackup(filePath: string, keys: string[], workDir: string): OpenedBackup {
  const contents = fs.readFileSync(filePath)
  if (contents.length === 0) throw new Error('The backup file is empty')

  // Decided by the contents, not the name, which may have been changed on a USB stick.
  const isPlainZip = contents.subarray(0, 4).equals(Buffer.from('PK\x03\x04', 'latin1'))
  const { zip, key } = isPlainZip ? { zip: contents, key: null } : unlock(contents, keys)

  const database = readArchiveEntry(zip, LEGACY_ARCHIVE_DB_NAMES)
  if (!database) throw new Error('Backup does not contain a database file')
  if (!database.intact) throw new Error('The backup file is incomplete or damaged')

  const databasePath = path.join(workDir, ARCHIVE_DB_NAME)
  fs.writeFileSync(databasePath, database.data)

  return {
    ...verifySqliteFile(databasePath),
    databasePath,
    key,
    timestamp: readTimestamp(zip) ?? fs.statSync(filePath).mtime.toISOString()
  }
}

function unlock(contents: Buffer, keys: string[]): { zip: Buffer; key: string } {
  for (const key of keys) {
    try {
      return { zip: decryptData(contents, key), key }
    } catch (error) {
      if ((error as Error).message.startsWith('Unsupported backup format')) throw error
      /* try the next key */
    }
  }
  throw new BackupLockedError('No recovery key on this computer opens this backup')
}

function readTimestamp(zip: Buffer): string | null {
  try {
    // Backups made before the archive fix have a wrong checksum here, but the
    // text itself is fine.
    const entry = readArchiveEntry(zip, [ARCHIVE_METADATA_NAME])
    const { timestamp } = JSON.parse(entry?.data.toString('utf-8') ?? '{}') as BackupMetadata
    return Number.isNaN(Date.parse(timestamp)) ? null : timestamp
  } catch {
    return null
  }
}

export interface BackupFile {
  path: string
  timestamp: string
  size: number
  valid: boolean
}

/**
 * List available local backups. The timestamp comes from the file's own mtime —
 * reverse-engineering it from the filename produced "Invalid Date", because the
 * separators in the ISO date are the same hyphens the encoding replaced.
 */
export function listBackups(): BackupFile[] {
  const backupDir = getBackupDir()
  if (!fs.existsSync(backupDir)) return []

  return fs
    .readdirSync(backupDir)
    .filter((f) => BACKUP_FILE_RE.test(f))
    .map((f) => {
      const filePath = path.join(backupDir, f)
      const stats = fs.statSync(filePath)
      return {
        path: filePath,
        timestamp: stats.mtime.toISOString(),
        size: stats.size,
        // A zero-byte file is the residue of a failed run; never offer it for restore.
        valid: stats.size > 0
      }
    })
    .sort((a, b) => b.timestamp.localeCompare(a.timestamp))
}
