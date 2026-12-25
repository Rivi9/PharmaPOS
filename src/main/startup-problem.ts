/**
 * Why PharmaPOS could not start, in terms the person at the till can act on.
 *
 * - `damaged`: the database itself is the problem, so a backup can fix it
 * - `newer`: the data was last used by a newer version of the app
 * - `disk-full` / `unreadable`: the computer is the problem, the data is fine
 * - `unknown`: anything else
 */
export type StartupProblem = 'damaged' | 'newer' | 'disk-full' | 'unreadable' | 'unknown'

/** `code` on the error thrown for a database from a newer version of the app. */
export const DATABASE_TOO_NEW = 'DATABASE_TOO_NEW'
/** `code` on the error thrown for an empty or missing database that should hold data. */
export const DATABASE_LOST = 'DATABASE_LOST'

/**
 * @param databaseIsSound asked only when the error does not settle it, because
 *   it reads the whole file
 */
export function classifyStartupError(
  error: unknown,
  databaseIsSound: () => boolean
): StartupProblem {
  const code = String((error as { code?: unknown } | null)?.code ?? '')

  if (code === DATABASE_TOO_NEW) return 'newer'
  if (code === DATABASE_LOST) return 'damaged'
  if (code.startsWith('SQLITE_CORRUPT') || code === 'SQLITE_NOTADB') return 'damaged'
  if (code === 'SQLITE_FULL' || code === 'ENOSPC') return 'disk-full'
  if (
    /^SQLITE_(BUSY|LOCKED|CANTOPEN|READONLY|PERM)/.test(code) ||
    ['EACCES', 'EPERM', 'EBUSY'].includes(code)
  ) {
    return 'unreadable'
  }
  return databaseIsSound() ? 'unknown' : 'damaged'
}

export function startupMessage(problem: StartupProblem): { message: string; detail: string } {
  switch (problem) {
    case 'damaged':
      return {
        message: 'PharmaPOS cannot open its database',
        detail: 'The database is damaged or empty. Nothing has been deleted.'
      }
    case 'newer':
      return {
        message: 'This version of PharmaPOS is too old',
        detail:
          'The data on this computer was last used by a newer version. Install the latest version of PharmaPOS, then open it again. Your data is safe.'
      }
    case 'disk-full':
      return {
        message: 'This computer has run out of disk space',
        detail: 'Free some space, then open PharmaPOS again. Your data is safe.'
      }
    case 'unreadable':
      return {
        message: 'PharmaPOS cannot read its database',
        detail:
          'Another program may be using it. Restart the computer, then open PharmaPOS again. Your data has not been changed.'
      }
    case 'unknown':
      return {
        message: 'PharmaPOS could not start',
        detail:
          'Restart the computer, then open PharmaPOS again. If this keeps happening, contact support. Your data has not been deleted.'
      }
  }
}
