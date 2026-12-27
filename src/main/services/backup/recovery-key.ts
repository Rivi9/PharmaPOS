import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import Database from 'better-sqlite3'
import { app, safeStorage } from 'electron'
import { getDatabase, getDatabasePath } from '../database'
import { logError, logInfo, logWarning } from '../logging/logger'
import { writeFileSafely } from './files'

const SETTING_KEY = 'backup_recovery_key_protected'
/** Present while the operator has a new key they have not been shown yet. */
const REPLACED_KEY = 'backup_recovery_key_replaced'

/**
 * Alphabet without characters that are easily confused when transcribed by hand
 * (no I/L/1, no O/0, no U). The operator has to be able to copy this off a screen
 * onto paper and type it back correctly, possibly months later.
 */
const ALPHABET = 'ABCDEFGHJKMNPQRSTVWXYZ23456789'
const KEY_LENGTH = 30
const KEY_FORMAT = /^[A-Z2-9]{5}(-[A-Z2-9]{5}){5}$/

const grouped = (chars: string): string => chars.match(/.{1,5}/g)?.join('-') ?? ''

/** e.g. `K7QF2-M9XBT-RW4HP-DN6SY-J38ZA-CDEFG` — 30 chars, ~147 bits. */
function generateRecoveryKey(): string {
  const bytes = crypto.randomBytes(KEY_LENGTH)
  return grouped(Array.from(bytes, (b) => ALPHABET[b % ALPHABET.length]).join(''))
}

/**
 * Every way a typed key may have been meant: in lower case, without the dashes,
 * or as the free-form password that backups from early versions used.
 */
export function typedKeyForms(typed: string): string[] {
  const bare = typed.toUpperCase().replace(/[^A-Z0-9]/g, '')
  const forms = [typed.trim().toUpperCase(), typed, typed.trim()]
  if (bare.length === KEY_LENGTH) forms.unshift(grouped(bare))
  return [...new Set(forms)].filter((form) => form !== '')
}

function readSetting(key: string): string | null {
  const row = getDatabase().prepare('SELECT value FROM settings WHERE key = ?').get(key) as
    | { value: string }
    | undefined
  return row?.value ?? null
}

function writeSetting(key: string, value: string): void {
  getDatabase()
    .prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`
    )
    .run(key, value)
}

function protect(key: string): string {
  return safeStorage.encryptString(key).toString('base64')
}

/** The key inside a protected value, or null when this computer cannot open it. */
function unprotect(value: string): string | null {
  try {
    const key = safeStorage.decryptString(Buffer.from(value, 'base64'))
    // The wrong secret can decrypt to garbage instead of failing.
    return KEY_FORMAT.test(key) ? key : null
  } catch {
    return null
  }
}

/**
 * The same protected keys, kept outside the database as well, current one first.
 *
 * Inside the database alone, the key was lost exactly when it was needed: a
 * database too damaged to open could not give up the key to its own backups.
 * Older keys stay listed because older backups on this computer still need them.
 */
function keyFilePath(): string {
  return path.join(app.getPath('userData'), 'backup-keys.json')
}

function readKeyFile(): string[] {
  try {
    const values: unknown = JSON.parse(fs.readFileSync(keyFilePath(), 'utf-8'))
    return Array.isArray(values) ? values.filter((v) => typeof v === 'string') : []
  } catch {
    return []
  }
}

/** Make `key` the current one in the key file. `unreadable` is kept in case it opens again. */
function rememberKey(key: string, unreadable?: string | null): void {
  const values = readKeyFile()
  if (values.length > 0 && unprotect(values[0]) === key) return
  const others = values.filter((value) => unprotect(value) !== key)
  if (unreadable && !others.includes(unreadable)) others.push(unreadable)
  try {
    writeFileSafely(keyFilePath(), JSON.stringify([protect(key), ...others].slice(0, 10)))
  } catch (error) {
    // The database still holds the key, so backups carry on.
    logError('Could not keep a copy of the backup recovery key', error as Error)
  }
}

/** The protected key in the live database file, read without opening it for writing. */
function readKeyFromDatabaseFile(): string | null {
  try {
    const probe = new Database(getDatabasePath(), { readonly: true, fileMustExist: true })
    try {
      const row = probe.prepare('SELECT value FROM settings WHERE key = ?').get(SETTING_KEY) as
        | { value: string }
        | undefined
      return row?.value ?? null
    } finally {
      probe.close()
    }
  } catch {
    return null
  }
}

/**
 * Every recovery key this computer can still open, current one first. Works
 * without a usable database, so a backup can be restored in place of a damaged one.
 */
export function knownRecoveryKeys(): string[] {
  if (!safeStorage.isEncryptionAvailable()) return []
  const keys = [readKeyFromDatabaseFile(), ...readKeyFile()].map((value) =>
    value ? unprotect(value) : null
  )
  return [...new Set(keys.filter((key) => key !== null))]
}

/**
 * The key every backup is encrypted with.
 *
 * Stored on disk only in the form produced by Electron's `safeStorage` (DPAPI on
 * Windows), so reading the settings table does not reveal it — which matters,
 * because that table is itself inside every backup.
 *
 * It is deliberately *also* a transcribable string the operator can write down.
 * A purely machine-bound key would make every archive unreadable the moment the
 * POS machine dies, which is exactly the disaster the backups exist for.
 */
export function getBackupRecoveryKey(): string {
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error(
      'Operating system encryption is unavailable, so the backup key cannot be stored safely. ' +
        'Backups are disabled until this is resolved.'
    )
  }

  const stored = readSetting(SETTING_KEY)
  const current = stored ? unprotect(stored) : null
  if (current) {
    rememberKey(current)
    return current
  }

  // Restored settings hold a key only the old computer can open. Failing on it
  // meant no backup ever succeeded again, so go back to this computer's own key.
  const remembered = readKeyFile().map(unprotect).find(Boolean)
  if (remembered) {
    writeSetting(SETTING_KEY, protect(remembered))
    return remembered
  }

  const key = generateRecoveryKey()
  writeSetting(SETTING_KEY, protect(key))
  rememberKey(key, stored)
  if (stored) {
    writeSetting(REPLACED_KEY, '1')
    logWarning('The stored backup recovery key cannot be opened here — made a new one')
  } else {
    logInfo('Generated a new backup recovery key')
  }
  return key
}

/** Use `key` for this computer's backups from now on. Anything but a recovery key is ignored. */
export function adoptRecoveryKey(key: string): void {
  if (!KEY_FORMAT.test(key) || !safeStorage.isEncryptionAvailable()) return
  writeSetting(SETTING_KEY, protect(key))
  rememberKey(key)
}

/** The operator has the current key: they have just typed it, or been shown it. */
export function markRecoveryKeySeen(): void {
  if (isRecoveryKeyReplaced()) writeSetting(REPLACED_KEY, '')
}

/** A new key was made because the old one could not be opened, and nobody has seen it yet. */
export function isRecoveryKeyReplaced(): boolean {
  return readSetting(REPLACED_KEY) === '1'
}

/** The recovery key for the screen, which counts as the operator having been told. */
export function revealRecoveryKey(): { key: string; replaced: boolean } {
  const key = getBackupRecoveryKey()
  const replaced = isRecoveryKeyReplaced()
  markRecoveryKeySeen()
  return { key, replaced }
}
