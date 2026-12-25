import fs from 'fs'
import Database from 'better-sqlite3'

export interface DatabaseFileInfo {
  /** `PRAGMA user_version` — which release's schema the file has. */
  schemaVersion: number
  /** Zero for a backup taken before the setup wizard was finished. */
  users: number
}

/** Open a database file read-only and confirm SQLite considers it sound. */
export function verifySqliteFile(filePath: string): DatabaseFileInfo {
  const header = Buffer.alloc(16)
  const fd = fs.openSync(filePath, 'r')
  try {
    fs.readSync(fd, header, 0, 16, 0)
  } finally {
    fs.closeSync(fd)
  }
  if (header.toString('utf8', 0, 15) !== 'SQLite format 3') {
    throw new Error('Backup does not contain a valid SQLite database')
  }

  const probe = new Database(filePath, { readonly: true, fileMustExist: true })
  try {
    const result = probe.pragma('integrity_check', { simple: true })
    if (result !== 'ok') {
      throw new Error(`Backup failed integrity check: ${String(result)}`)
    }
    // Sanity-check that this is actually our schema, not some other SQLite file.
    probe.prepare('SELECT 1 FROM sales LIMIT 1').get()
    const { users } = probe.prepare('SELECT COUNT(*) AS users FROM users').get() as {
      users: number
    }
    return { schemaVersion: probe.pragma('user_version', { simple: true }) as number, users }
  } finally {
    probe.close()
  }
}
