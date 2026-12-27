import { app, shell, BrowserWindow, ipcMain } from 'electron'
import { join, basename, resolve } from 'path'
import { spawnSync } from 'child_process'
import { electronApp, optimizer } from '@electron-toolkit/utils'

// Forge Vite plugin injects these globals at build time
declare const MAIN_WINDOW_VITE_DEV_SERVER_URL: string
declare const MAIN_WINDOW_VITE_NAME: string

interface CartData {
  items?: { name?: string }[]
  total?: number
  currency?: string
}

interface SaleData {
  total?: number
  change_given?: number
  currency?: string
}
import { registerIpcHandlers } from './ipc/handlers'
import { initializeAggregationJob } from './jobs/aggregation'
import { startBackupScheduler } from './services/backup/scheduler'
import { confirmClose, isCloseConfirmed, runShutdownCleanup } from './shutdown'
import { initializeErrorTracking, setupGlobalErrorHandlers } from './services/logging/error-handler'
import { logInfo, logError } from './services/logging/logger'
import { initializeAutoUpdater } from './services/updates/auto-updater'
import { IPC_CHANNELS } from './ipc/channels'
import { pruneDeadSessions } from './ipc/session'
import { withPermission, actingUserId } from './ipc/middleware'
import { logAudit } from './services/audit'
import * as poleDisplay from './services/pole-display'
import { discardPreviousDatabase, getDatabase } from './services/database'
import { handleStartupFailure, openDatabaseAtStartup } from './startup'
import { squirrelHook } from './squirrel-command'
import { applyAppMenu } from './app-menu'
import { guardRenderer, type RendererGuard } from './renderer-guard'

/**
 * Squirrel.Windows runs the installed executable with a `--squirrel-*` argument
 * at install, update and uninstall. Those runs must not open a window, or the
 * app would briefly launch in full during every install and update.
 *
 * They must not touch the database either. `--squirrel-updated` runs while the
 * old version is still open and selling; upgrading the schema there changed it
 * underneath that version. The upgrade happens at the first real launch instead.
 *
 * Returns true when this process was an installer hook and should exit.
 */
function handleSquirrelEvent(): boolean {
  const command = squirrelHook(process.argv, process.platform)
  if (!command) return false

  // Update.exe lives one directory above the versioned app folder.
  const updateExe = resolve(process.execPath, '..', '..', 'Update.exe')
  const exeName = basename(process.execPath)
  const runUpdate = (args: string[]): void => {
    try {
      spawnSync(updateExe, args, { timeout: 15_000 })
    } catch {
      /* shortcut management is best-effort — never block the install */
    }
  }

  switch (command) {
    case '--squirrel-install':
    case '--squirrel-updated':
      runUpdate(['--createShortcut', exeName])
      break

    case '--squirrel-uninstall':
      runUpdate(['--removeShortcut', exeName])
      break

    case '--squirrel-obsolete':
      break
  }

  // exit() rather than quit(): the End-Shift close guard must not trap an installer hook.
  app.exit(0)
  return true
}

// Runs before anything else boots. app.exit() terminates the process, so nothing
// below executes when this was an installer hook.
handleSquirrelEvent()

// One till, one process. Two instances on the same SQLite file means two
// independent receipt-number generators handing out the same receipt number,
// and two WAL writers. Double-tapping the desktop shortcut did exactly that.
// Squirrel's own hooks have already exited above, so this only guards real
// launches; the outgoing process releases the lock before Update.exe relaunches.
if (!app.requestSingleInstanceLock()) {
  app.exit(0)
}

// Initialize error tracking
initializeErrorTracking()
setupGlobalErrorHandlers()

// The close-confirmed flag lives in ./shutdown so the updater can release it
// too — see the comment there.
let mainWindowRef: BrowserWindow | null = null
let rendererGuard: RendererGuard | null = null

// Log app start
logInfo('Application starting', {
  version: app.getVersion(),
  platform: process.platform,
  arch: process.arch
})

function createWindow(): BrowserWindow {
  // Create the browser window.
  const mainWindow = new BrowserWindow({
    width: 900,
    height: 670,
    title: `PharmaPOS v${app.getVersion()}`,
    show: false,
    autoHideMenuBar: true,
    ...(process.platform === 'linux' ? { icon: join(__dirname, '../../resources/icon.png') } : {}),
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      sandbox: false,
      devTools: !app.isPackaged
    }
  })

  mainWindow.on('ready-to-show', () => {
    mainWindow.maximize()
    mainWindow.show()
  })

  mainWindow.webContents.setWindowOpenHandler((details) => {
    shell.openExternal(details.url)
    return { action: 'deny' }
  })

  // Forge Vite plugin: use dev server URL in dev, bundled HTML in production
  if (MAIN_WINDOW_VITE_DEV_SERVER_URL) {
    mainWindow.loadURL(MAIN_WINDOW_VITE_DEV_SERVER_URL)
  } else {
    mainWindow.loadFile(join(__dirname, `../renderer/${MAIN_WINDOW_VITE_NAME}/index.html`))
  }

  return mainWindow
}

// This method will be called when Electron has finished
// initialization and is ready to create browser windows.
// Some APIs can only be used after this event occurs.
app.whenReady().then(startApp).catch(handleStartupFailure)

/**
 * Everything up to and including the window. A throw in here means there is
 * nothing to show, and is reported by `handleStartupFailure`.
 */
function startApp(): void {
  applyAppMenu()

  // Open the database and bring its schema up to date
  openDatabaseAtStartup()

  // Register IPC handlers
  registerIpcHandlers()

  // Initialize daily aggregation job
  initializeAggregationJob()

  // Start automatic backups. Nothing used to call this at launch, so scheduled
  // backups never ran; it also performs a catch-up if one was missed while the
  // machine was switched off overnight.
  startBackupScheduler()

  // Set app user model id for windows
  electronApp.setAppUserModelId('com.electron')

  // Default open or close DevTools by F12 in development
  // and ignore CommandOrControl + R in production.
  // see https://github.com/alex8088/electron-toolkit/tree/master/packages/utils
  // A reloaded or crashed renderer must not leave an authenticated session bound
  // to a webContents id that a later renderer could be assigned.
  app.on('browser-window-created', (_, window) => {
    pruneDeadSessions()
    window.webContents.on('destroyed', () => pruneDeadSessions())
  })

  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
  })

  // IPC test
  ipcMain.on('ping', () => console.log('pong'))

  const mainWindow = createWindow()
  mainWindowRef = mainWindow
  const guard = guardRenderer(mainWindow)
  rendererGuard = guard

  // Second launch attempt — bring the running till forward instead of starting
  // a rival process. Without this the operator sees nothing happen and taps again.
  app.on('second-instance', () => {
    if (mainWindow.isDestroyed()) return
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.show()
    mainWindow.focus()
  })

  // ── Window close interception ──────────────────────────────────────────────
  // Dual-layer protection against Alt+F4 / OS close button.
  // Layer 1: mainWindow 'close' event — preventDefault() stops normal close.
  // Layer 2: app 'before-quit' — catches app.quit() if layer 1 fails on Windows.
  // The renderer sends APP_CONFIRM_CLOSE when the user completes End Shift
  // (or when there is no active shift). Only then do we allow the app to exit.
  mainWindow.on('close', (event) => {
    if (isCloseConfirmed()) return
    event.preventDefault()
    if (guard.isUnreachable()) {
      // Nobody is left to confirm. The shift stays open for the next launch.
      logInfo('Closing a window that no longer responds')
      confirmClose()
      mainWindow.destroy()
      return
    }
    mainWindow.webContents.send(IPC_CHANNELS.APP_CLOSE_REQUESTED)
    guard.probe()
  })

  ipcMain.on(IPC_CHANNELS.APP_CONFIRM_CLOSE, () => {
    confirmClose()
    mainWindow.destroy()
  })

  // Used after a database restore. app.exit() bypasses `before-quit`, so the
  // End-Shift guard cannot trap us here — the database has already been closed
  // and swapped by restoreBackup(), and continuing to run would be unsafe. It
  // bypasses the cleanup too, so that is called directly.
  ipcMain.on(IPC_CHANNELS.APP_RELAUNCH, () => {
    confirmClose()
    runShutdownCleanup()
    app.relaunch()
    app.exit(0)
  })

  // ── Pole display — auto-connect from saved settings ───────────────────────
  try {
    const db = getDatabase()
    const portRow = db.prepare("SELECT value FROM settings WHERE key = 'display_port'").get() as
      | { value: string }
      | undefined
    const baudRow = db
      .prepare("SELECT value FROM settings WHERE key = 'display_baud_rate'")
      .get() as { value: string } | undefined
    const savedPort = portRow?.value
    // 2400 is the OCPD-LED8's factory rate. It was 9600 here, in the settings
    // seed and in the save handler — and the port opens fine at the wrong rate,
    // so nothing detected it and the pole simply stayed blank.
    const savedBaud = parseInt(baudRow?.value ?? '2400', 10)
    if (savedPort) {
      poleDisplay.openDisplay(savedPort, savedBaud).catch((err: Error) => {
        logError('Could not auto-connect pole display', { port: savedPort, error: err.message })
      })
    }
  } catch (err: unknown) {
    logError('Failed to read display settings for auto-connect', {
      error: err instanceof Error ? err.message : String(err)
    })
  }

  // ── Pole display IPC handlers ──────────────────────────────────────────────

  // Both handlers returned `{ success: true }` even with nothing connected, and
  // the renderer's `.catch(() => {})` meant a dead display was indistinguishable
  // from a working one. `success` now means the pole actually received it (H6).

  // Cart updated — running total to the pole display.
  ipcMain.handle(IPC_CHANNELS.DISPLAY_UPDATE, (_event, cartData: CartData) => {
    if (!poleDisplay.isConnected()) return { success: false, reason: 'not connected' }
    const lastItem = cartData?.items?.at(-1)
    const itemName = lastItem?.name ?? ''
    poleDisplay.showCartUpdate(itemName, cartData?.total ?? 0, cartData?.currency ?? 'Rs.')
    return { success: true }
  })

  // Sale complete — total, then change.
  ipcMain.handle(IPC_CHANNELS.DISPLAY_SALE_COMPLETE, (_event, saleData: SaleData) => {
    if (!poleDisplay.isConnected()) return { success: false, reason: 'not connected' }
    poleDisplay.showSaleComplete(
      saleData?.total ?? 0,
      saleData?.change_given ?? 0,
      saleData?.currency ?? 'Rs.'
    )
    return { success: true }
  })

  // List available COM ports
  ipcMain.handle(IPC_CHANNELS.DISPLAY_LIST_PORTS, async () => {
    return await poleDisplay.listPorts()
  })

  // Connect to a COM port.
  // Configuring the pole is a Settings action and writes settings, so it carries
  // the same gate as SETTINGS_SET — it used to need no login at all.
  ipcMain.handle(IPC_CHANNELS.DISPLAY_CONNECT, async (event, { port, baudRate }) => {
    return withPermission(event, 'settings:update', async () => {
      const baud = baudRate ?? 2400
      await poleDisplay.openDisplay(port, baud)
      const before = poleDisplay.savedDisplay()
      const save = getDatabase().prepare(
        "INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now'))"
      )
      save.run('display_port', port)
      save.run('display_baud_rate', String(baud))
      if (before?.port !== port || before?.baudRate !== baud) {
        logAudit({
          userId: actingUserId(event),
          action: 'SETTINGS_UPDATED',
          entityType: 'setting',
          entityId: 'pole_display',
          details: { from: before, to: { port, baudRate: baud } }
        })
      }
      return { success: true }
    })
  })

  // Disconnect
  ipcMain.handle(IPC_CHANNELS.DISPLAY_DISCONNECT, async (event) => {
    return withPermission(event, 'settings:update', async () => {
      await poleDisplay.closeDisplay()
      return { success: true }
    })
  })

  // Test — send a test message
  ipcMain.handle(IPC_CHANNELS.DISPLAY_TEST, (event) => {
    return withPermission(event, 'settings:update', () => {
      poleDisplay.sendTestMessage()
      return { success: true }
    })
  })

  // Get current connection status
  ipcMain.handle(IPC_CHANNELS.DISPLAY_GET_STATUS, () => {
    return poleDisplay.getStatus()
  })

  // Initialize auto-updater. The till sells without it, so a failure is only logged.
  try {
    initializeAutoUpdater(mainWindow)
  } catch (error) {
    logError('Could not start the auto-updater', error as Error)
  }

  // Started, so a database that was just restored works.
  try {
    discardPreviousDatabase()
  } catch (error) {
    logError('Could not remove the previous database', error as Error)
  }

  app.on('activate', function () {
    // On macOS it's common to re-create a window in the app when the
    // dock icon is clicked and there are no other windows open.
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
}

// Quit when all windows are closed, except on macOS. There, it's common
// for applications and their menu bar to stay active until the user quits
// explicitly with Cmd + Q.
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

// Before-quit fires when app.quit() is called (triggered by window-all-closed on Windows).
// Layer 2: if closingConfirmed is still false here, the OS forced a quit without going
// through our EndShift flow. Intercept, restore the window, and re-send the close signal.
// If closingConfirmed is true, the window is already destroyed — just run cleanup.
app.on('before-quit', (event) => {
  if (!isCloseConfirmed()) {
    const win = mainWindowRef
    if (win && !win.isDestroyed() && !rendererGuard?.isUnreachable()) {
      event.preventDefault()
      win.show()
      win.focus()
      win.webContents.send(IPC_CHANNELS.APP_CLOSE_REQUESTED)
    } else {
      // No window, or a dead one — nobody is left to confirm, so allow the quit.
      confirmClose()
      runShutdownCleanup()
    }
    return
  }
  // Confirmed — run cleanup before the process exits
  runShutdownCleanup()
})

// In this file you can include the rest of your app's specific main process
// code. You can also put them in separate files and require them here.
