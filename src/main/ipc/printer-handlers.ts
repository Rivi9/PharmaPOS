import { ipcMain, type IpcMainInvokeEvent } from 'electron'
import { IPC_CHANNELS } from './channels'
import { withPermission, actingUserId } from './middleware'
import { logAudit } from '../services/audit'
import {
  initializePrinter,
  getPrinterConfig,
  getActivePrinterConfig,
  PrinterNotConfiguredError,
  savePrinterConfig,
  testPrinter,
  openCashDrawer,
  listUSBPrinters,
  getPrinter,
  type PrinterConfig
} from '../services/printer/thermal-printer'
import { printReceipt, printShiftReport } from '../services/printer/receipt-formatter'
import { logError } from '../services/logging/logger'
import {
  unsupportedCharacters,
  resetUnsupportedCharacters
} from '../services/printer/escpos-builder'

/**
 * Record a change to where receipts go. `saved: false` is the wizard's Test,
 * which redirects this till until it is restarted without saving anything.
 */
function auditPrinterChange(
  event: IpcMainInvokeEvent,
  before: PrinterConfig,
  after: PrinterConfig,
  saved: boolean
): void {
  const keys = ['type', 'interface', 'path', 'ip', 'port', 'width'] as const
  // '' and "not set" mean the same thing to the printer code.
  if (keys.every((key) => (before[key] || null) === (after[key] || null))) return
  logAudit({
    userId: actingUserId(event),
    action: 'SETTINGS_UPDATED',
    entityType: 'setting',
    entityId: 'printer',
    details: { from: before, to: after, saved }
  })
}

/**
 * None of these channels had a session or permission check. Saving or
 * re-initialising the config with a renderer-chosen network address redirects
 * every receipt — customer names, phones, what they were dispensed — to another
 * machine; opening the drawer needed no login at all. Configuration is now
 * admin-only (as the Settings screen that drives it already is), and the
 * till-side channels need someone signed in to sell.
 *
 * Refusals come back through the same `{ success: false, error }` envelope as a
 * printer fault, because that is what every caller already handles.
 */
export function registerPrinterHandlers(): void {
  ipcMain.handle(IPC_CHANNELS.PRINTER_GET_CONFIG, (event) => {
    return withPermission(event, 'settings:view', () => getPrinterConfig())
  })

  ipcMain.handle(IPC_CHANNELS.PRINTER_INITIALIZE, async (event, config?: PrinterConfig) => {
    try {
      await withPermission(event, 'settings:update', () => {
        const before = getActivePrinterConfig()
        initializePrinter(config)
        auditPrinterChange(event, before, getActivePrinterConfig(), config === undefined)
      })
      return { success: true }
    } catch (error) {
      console.warn('Printer initialize failed:', (error as Error).message)
      return { success: false, error: (error as Error).message }
    }
  })

  ipcMain.handle(IPC_CHANNELS.PRINTER_TEST, async (event) => {
    try {
      await withPermission(event, 'settings:update', () => testPrinter())
      return { success: true }
    } catch (error) {
      console.warn('Printer test failed:', (error as Error).message)
      return { success: false, error: (error as Error).message }
    }
  })

  ipcMain.handle(IPC_CHANNELS.PRINTER_SAVE_CONFIG, async (event, config: PrinterConfig) => {
    try {
      await withPermission(event, 'settings:update', () => {
        const before = getPrinterConfig()
        savePrinterConfig(config)
        auditPrinterChange(event, before, getPrinterConfig(), true)
      })
      return { success: true }
    } catch (error) {
      console.warn('Printer save config failed:', (error as Error).message)
      return { success: false, error: (error as Error).message }
    }
  })

  ipcMain.handle(IPC_CHANNELS.PRINTER_LIST_USB, async () => {
    return await listUSBPrinters()
  })

  ipcMain.handle(IPC_CHANNELS.PRINTER_PRINT_RECEIPT, async (event, data) => {
    try {
      await withPermission(event, 'sales:create', () => undefined)
      const printer = getPrinter()
      const { reprint, ...receipt } = data as { reprint?: boolean }
      resetUnsupportedCharacters()
      await printReceipt(printer, receipt as never, { reprint })
      // M11: characters a CP437 printer cannot represent used to become '?'
      // silently, so Sinhala or Tamil text reached the customer as ????????.
      // The print still succeeds — refusing it would be worse — but the caller
      // is told, so it can be raised with the operator rather than discovered
      // on a dispensing record.
      const unsupported = unsupportedCharacters()
      return unsupported.length > 0
        ? {
            success: true,
            warning:
              `The printer cannot print these characters: ${unsupported.join(' ')} — ` +
              'they came out as "?". Use Latin text for anything that must appear on a receipt.'
          }
        : { success: true }
    } catch (error) {
      logError('Print receipt failed', error as Error)
      return { success: false, error: (error as Error).message }
    }
  })

  ipcMain.handle(IPC_CHANNELS.PRINTER_PRINT_SHIFT_REPORT, async (event, data) => {
    try {
      await withPermission(event, 'shifts:manage', () => undefined)
      const printer = getPrinter()
      await printShiftReport(printer, data)
      return { success: true }
    } catch (error) {
      console.warn('Print shift report failed:', (error as Error).message)
      return { success: false, error: (error as Error).message }
    }
  })

  ipcMain.handle(IPC_CHANNELS.PRINTER_OPEN_DRAWER, async (event) => {
    try {
      await withPermission(event, 'sales:create', () => openCashDrawer())
      return { success: true }
    } catch (error) {
      // Not a fault: a shop with no printer has no drawer on it either, and this
      // runs after every cash sale. Flagged so the till can stay quiet.
      if (error instanceof PrinterNotConfiguredError) {
        return { success: false, notConfigured: true, error: error.message }
      }
      console.warn('Open cash drawer failed:', (error as Error).message)
      return { success: false, error: (error as Error).message }
    }
  })
}
