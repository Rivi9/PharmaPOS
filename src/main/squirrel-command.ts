/**
 * The Squirrel.Windows installer hook this process was started for, or null for
 * a normal launch.
 *
 * `--squirrel-firstrun` is not a hook: Squirrel passes it when it opens the app
 * for the operator right after installing. It used to be caught with the others
 * and exit, so nothing appeared at the end of an install.
 */
export function squirrelHook(argv: string[], platform: NodeJS.Platform): string | null {
  if (platform !== 'win32') return null
  const command = argv[1]
  if (!command?.startsWith('--squirrel-') || command === '--squirrel-firstrun') return null
  return command
}
