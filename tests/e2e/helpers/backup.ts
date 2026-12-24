import { spawn } from 'child_process'
import fs from 'fs'
import { createRequire } from 'module'
import { DatabaseSync } from 'node:sqlite'
import os from 'os'
import path from 'path'
import { readArchiveEntry, writeArchive } from '../../../src/main/services/backup/archive'
import { decryptData, encryptData } from '../../../src/main/services/backup/encryption'
import {
  electronBinary,
  isolatedEnv,
  launchApp,
  PROJECT_ROOT,
  type LaunchedApp,
  type LaunchOptions
} from './app'

const STUB = path.join(__dirname, 'main-stub.cjs')

interface StubEntry {
  dialog?: { message: string; detail: string; buttons: string[] }
  openPath?: string
  relaunch?: boolean
}

const stubLog = (userDataDir: string): string => `${userDataDir}.stub.log`

/** What the main process did that the stub intercepted, oldest first. */
export function stubEntries(userDataDir: string): StubEntry[] {
  if (!fs.existsSync(stubLog(userDataDir))) return []
  return fs
    .readFileSync(stubLog(userDataDir), 'utf-8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as StubEntry)
}

/** `launchApp` with `app.relaunch()` recorded instead of done. */
export async function launchStubbed(options: LaunchOptions = {}): Promise<LaunchedApp> {
  const userDataDir =
    options.userDataDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'pharmapos-e2e-'))
  fs.rmSync(stubLog(userDataDir), { force: true })
  const ctx = await launchApp({
    ...options,
    userDataDir,
    electronArgs: ['-r', STUB],
    env: { E2E_STUB_LOG: stubLog(userDataDir), ...options.env }
  })
  return {
    ...ctx,
    close: async () => {
      await ctx.close()
      fs.rmSync(stubLog(userDataDir), { force: true })
    }
  }
}

/**
 * Start the app on a profile it cannot open, answer its dialogs, and wait for it
 * to exit. Not through Playwright: there is no window to attach to, and the
 * process may be gone before it has connected.
 */
export async function startExpectingFailure(
  userDataDir: string,
  answers: string[]
): Promise<{ code: number | null; entries: StubEntry[] }> {
  fs.rmSync(stubLog(userDataDir), { force: true })
  const child = spawn(
    electronBinary(),
    ['-r', STUB, PROJECT_ROOT, `--user-data-dir=${userDataDir}`],
    {
      stdio: 'ignore',
      env: {
        ...isolatedEnv(userDataDir),
        E2E_STUB_LOG: stubLog(userDataDir),
        E2E_DIALOG_ANSWERS: JSON.stringify(answers)
      }
    }
  )
  const code = await new Promise<number | null>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error('The app neither started nor exited'))
    }, 45_000)
    child.on('exit', (exitCode) => {
      clearTimeout(timer)
      resolve(exitCode)
    })
  })
  return { code, entries: stubEntries(userDataDir) }
}

/** Wait until the app process has exited by itself. */
export async function exited(ctx: LaunchedApp): Promise<void> {
  const { child } = ctx
  if (child.exitCode !== null) return
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('The app did not exit')), 30_000)
    child.once('exit', () => {
      clearTimeout(timer)
      resolve()
    })
  })
}

export const backupDir = (ctx: LaunchedApp): string => path.join(ctx.userDataDir, 'backups')
export const backupNames = (ctx: LaunchedApp): string[] => fs.readdirSync(backupDir(ctx))

/** Run SQL on a database file the app is not using, or is sharing in WAL mode. */
export function execOn(file: string, sql: string): void {
  const db = new DatabaseSync(file)
  try {
    db.exec(sql)
  } finally {
    db.close()
  }
}

/** A consistent copy of a database, changed with `sql` afterwards. */
export function snapshotOf(dbPath: string, target: string, sql = ''): string {
  fs.rmSync(target, { force: true })
  execOn(dbPath, `VACUUM INTO '${target.replace(/'/g, "''")}'`)
  if (sql) execOn(target, sql)
  return target
}

/**
 * An encrypted backup exactly as versions up to 2.0.2 wrote it: the metadata goes
 * in through `archive.append()`, which records a checksum and a size of zero.
 */
export async function writeOldStyleBackup(
  databaseFile: string,
  key: string,
  target: string
): Promise<void> {
  // archiver is untyped here, and the app's own copy is the point.
  const archiver = createRequire(path.join(PROJECT_ROOT, 'package.json'))('archiver')
  const zip = `${databaseFile}.zip`
  await new Promise<void>((resolve, reject) => {
    const output = fs.createWriteStream(zip)
    const archive = archiver('zip', { zlib: { level: 9 } })
    output.on('close', () => resolve())
    archive.on('error', reject)
    archive.pipe(output)
    archive.file(databaseFile, { name: 'database.db' })
    archive.append(JSON.stringify({ version: '1.0', timestamp: '2026-01-02T03:04:05.000Z' }), {
      name: 'metadata.json'
    })
    archive.finalize()
  })
  const bytes = fs.readFileSync(zip)
  if (readArchiveEntry(bytes, ['metadata.json'])?.intact !== false) {
    throw new Error('archiver no longer writes the broken entry this fixture needs')
  }
  fs.writeFileSync(target, encryptData(bytes, key))
  fs.rmSync(zip)
}

/** An unencrypted `.zip` backup, as the earliest versions made them. */
export const writePlainBackup = (databaseFile: string, target: string): Promise<void> =>
  writeArchive(target, [{ path: databaseFile, name: 'pharmapos.db' }])

/** Decrypt a backup into a plain database file, the way support would by hand. */
export function extractBackup(file: string, key: string, target: string): string {
  const zip = decryptData(fs.readFileSync(file), key)
  const entry = readArchiveEntry(zip, ['database.db', 'pharmapos.db'])
  if (!entry?.intact) throw new Error(`${file} holds no intact database`)
  fs.writeFileSync(target, entry.data)
  return target
}
