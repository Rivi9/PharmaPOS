import Database from 'better-sqlite3'
import { app } from 'electron'
import fs from 'fs'
import path from 'path'
import { initDb, pendingUpgradeFrom } from '../db/index'
import { configureConnection } from '../db/connection'
import { copyOrLink, flushToDisk, replaceFile } from './backup/files'
import { logInfo } from './logging/logger'

let db: Database.Database | null = null

/**
 * The one place the database filename is defined. Anything that copies, backs up
 * or restores the database MUST use this — a second hardcoded name here is what
 * silently broke backup and restore.
 */
export function getDatabasePath(): string {
  return process.env.TEST_DB_PATH
    ? process.env.TEST_DB_PATH
    : path.join(app.getPath('userData'), 'pharmapos.db')
}

export function getDatabase(): Database.Database {
  if (db) return db

  const opened = new Database(getDatabasePath())
  try {
    configureConnection(opened)
  } catch (error) {
    // Kept only once it works: a damaged file fails here, and the half-opened
    // handle would otherwise be handed to every later caller.
    opened.close()
    throw error
  }

  db = opened
  return db
}

/**
 * Open the live database and bring its schema up to date.
 *
 * Runs at normal startup only, never from the Squirrel update hook: that hook
 * fires while the old version is still open and selling, and changed the schema
 * underneath it.
 */
export function initializeDatabase(): void {
  const database = getDatabase()

  const upgradeFrom = pendingUpgradeFrom(database)
  if (upgradeFrom !== null) keepCopyBeforeUpgrade(database, upgradeFrom)

  initDb(database)

  console.log('Database initialized at:', app.getPath('userData'))
}

const UPGRADE_COPIES_KEPT = 2
const UPGRADE_COPY_RE = /^pharmapos-v(\d+)-.+\.db$/

/**
 * Copy the whole database aside before a schema upgrade touches it.
 *
 * These live outside the backups folder, so the daily backups cannot push them
 * out. A failure here stops the upgrade: a disk with no room for the copy has
 * none for the upgrade either.
 */
function keepCopyBeforeUpgrade(database: Database.Database, fromVersion: number): void {
  const dir = path.join(app.getPath('userData'), 'before-upgrade')
  fs.mkdirSync(dir, { recursive: true })
  for (const name of fs.readdirSync(dir)) {
    if (name.endsWith('.partial')) fs.rmSync(path.join(dir, name), { force: true })
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const name = `pharmapos-v${fromVersion}-${stamp}.db`
  const partial = path.join(dir, `${name}.partial`)
  database.prepare('VACUUM INTO ?').run(partial)
  flushToDisk(partial)
  replaceFile(partial, path.join(dir, name))
  logInfo('Copied the database before upgrading it', { fromVersion, name })

  // One copy per schema version, newest first. An upgrade that fails is retried
  // at every start, and those retries must not push out the older copy.
  const newestFirst = fs
    .readdirSync(dir)
    .filter((file) => UPGRADE_COPY_RE.test(file))
    .sort((a, b) => copyStamp(b).localeCompare(copyStamp(a)))
  const versions = new Set<string>()
  for (const file of newestFirst) {
    const version = UPGRADE_COPY_RE.exec(file)![1]
    if (versions.has(version) || versions.size >= UPGRADE_COPIES_KEPT) {
      fs.rmSync(path.join(dir, file), { force: true })
    } else {
      versions.add(version)
    }
  }
}

function copyStamp(name: string): string {
  return name.replace(/^pharmapos-v\d+-/, '')
}

const incomingPath = (): string => `${getDatabasePath()}.restoring`
const previousPath = (): string => `${getDatabasePath()}.bak`

/**
 * Put another database file in the place of the live one.
 *
 * The new file is written out in full beside the old one and then renamed over
 * it, so a power cut at any point leaves one complete database under the live
 * name. The old one stays as `.bak` until the next successful start.
 *
 * The caller MUST relaunch the app immediately afterwards.
 */
export function replaceDatabase(sourcePath: string): void {
  const dbPath = getDatabasePath()
  const incoming = incomingPath()
  const previous = previousPath()
  const wasOpen = db !== null

  try {
    // Everything that can run out of space happens before the live file is touched.
    fs.copyFileSync(sourcePath, incoming)
    flushToDisk(incoming)

    closeDatabase()
    if (fs.existsSync(dbPath)) {
      fs.rmSync(previous, { force: true })
      copyOrLink(dbPath, previous)
    }
    // A leftover WAL belongs to the old file. SQLite would replay it over the
    // new one, which is how a restore used to corrupt the data it had restored.
    for (const sidecar of [`${dbPath}-wal`, `${dbPath}-shm`]) fs.rmSync(sidecar, { force: true })
    replaceFile(incoming, dbPath)
  } catch (error) {
    fs.rmSync(incoming, { force: true })
    // Nothing was swapped, so a running app carries on with the data it had.
    if (wasOpen) initDb(getDatabase())
    throw error
  }
}

/** Called once the app has started: the restored database works, so drop the old one. */
export function discardPreviousDatabase(): void {
  for (const file of [previousPath(), incomingPath()]) fs.rmSync(file, { force: true })
}

export function closeDatabase(): void {
  const open = db
  db = null
  open?.close()
}

// Helper to generate UUID
export function generateId(): string {
  return crypto.randomUUID()
}
