import { app, dialog, shell } from 'electron'
import fs from 'fs'
import { closeDatabase, getDatabasePath, initializeDatabase } from './services/database'
import { clearWorkFiles, hasBackupFiles } from './services/backup/paths'
import { findLatestRestorableBackup, restoreBackup } from './services/backup/restore'
import { verifySqliteFile } from './services/backup/sqlite-file'
import type { BackupFile } from './services/backup/database-backup'
import { logError, logInfo } from './services/logging/logger'
import { setupFlagExists } from './services/setup/first-run'
import { confirmClose, runShutdownCleanup } from './shutdown'
import { formatDisplayDateTime } from '../shared/dates'
import { DATABASE_LOST, classifyStartupError, startupMessage } from './startup-problem'

/** Open the database for a normal launch. Throws when the app cannot start with it. */
export function openDatabaseAtStartup(): void {
  clearWorkFiles()
  assertDatabaseNotLost()
  initializeDatabase()
}

/**
 * SQLite treats an empty or absent file as a new database, so losing the data
 * looked like a fresh install: an empty shop, a new administrator, and a week
 * later the daily backups of that empty shop had pushed out every real one.
 */
function assertDatabaseNotLost(): void {
  const size = fs.statSync(getDatabasePath(), { throwIfNoEntry: false })?.size
  if (size !== undefined && size > 0) return
  // Without a database file, backups alone prove nothing: they may have been
  // copied onto a new computer. The setup flag shows this one was in use.
  const wasInUse = hasBackupFiles() && (size === 0 || setupFlagExists())
  if (wasInUse) {
    throw Object.assign(
      new Error(size === 0 ? 'The database file is empty' : 'The database file is missing'),
      { code: DATABASE_LOST }
    )
  }
}

function databaseIsSound(): boolean {
  try {
    verifySqliteFile(getDatabasePath())
    return true
  } catch {
    return false
  }
}

/**
 * Tell the operator why the app cannot start, offer what can be done, and exit.
 *
 * A failure here used to be logged and nothing else. No window appeared, but the
 * process stayed alive holding the single-instance lock, so every further tap on
 * the icon did nothing either.
 */
export async function handleStartupFailure(error: unknown): Promise<void> {
  logError('Startup failed', error)
  confirmClose()

  try {
    // Release the file before looking at it or replacing it.
    closeDatabase()
    const problem = classifyStartupError(error, databaseIsSound)
    const backup = problem === 'damaged' ? findLatestRestorableBackup() : null
    const { message, detail } = startupMessage(problem)
    const lines = [detail]
    if (backup) {
      lines.push(
        `The latest good backup is from ${formatDisplayDateTime(backup.timestamp)}. Restoring it brings everything back as it was then. Anything entered later has to be entered again. The damaged database is kept.`
      )
    } else if (problem === 'damaged') {
      lines.push('No backup on this computer could be opened. Contact support before going on.')
    }
    lines.push(`For support: ${error instanceof Error ? error.message : String(error)}`)
    await askWhatToDo(message, lines, backup)
  } catch (failure) {
    logError('Could not handle the startup failure', failure)
    dialog.showErrorBox('PharmaPOS could not start', String((error as Error)?.message ?? error))
  }

  runShutdownCleanup()
  app.exit(0)
}

async function askWhatToDo(
  message: string,
  lines: string[],
  backup: BackupFile | null
): Promise<void> {
  const buttons = [
    ...(backup ? ['Restore latest backup'] : []),
    'Open data folder',
    'Quit'
  ] as const
  const { response } = await dialog.showMessageBox({
    type: 'error',
    title: 'PharmaPOS',
    message,
    detail: lines.join('\n\n'),
    buttons: [...buttons],
    defaultId: 0,
    cancelId: buttons.length - 1,
    noLink: true
  })
  const choice = buttons[response]
  logInfo('Startup failure dialog answered', { choice })

  if (choice === 'Open data folder') {
    await shell.openPath(app.getPath('userData'))
  } else if (choice === 'Restore latest backup' && backup) {
    try {
      await restoreBackup(backup.path, undefined, { databaseDamaged: true })
    } catch (error) {
      logError('Restoring at startup failed', error)
      const failed = `The backup could not be restored: ${(error as Error).message}`
      return askWhatToDo(message, [failed, ...lines], backup)
    }
    app.relaunch()
  }
}
