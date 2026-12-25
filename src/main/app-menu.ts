import { app, Menu } from 'electron'

/**
 * Drop Electron's default menu from the installed app.
 *
 * It was only hidden: Alt brought it up at the till, with Reload and Toggle
 * Developer Tools in it. Development keeps it.
 *
 * On Windows, cut, copy, paste and select-all in text fields are handled by the
 * page itself and need no menu. On macOS they are menu items, so an Edit menu stays.
 */
export function applyAppMenu(): void {
  if (!app.isPackaged) return
  Menu.setApplicationMenu(
    process.platform === 'darwin'
      ? Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }])
      : null
  )
}
