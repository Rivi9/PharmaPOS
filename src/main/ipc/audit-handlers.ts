import { BrowserWindow, dialog, ipcMain } from 'electron'
import { IPC_CHANNELS } from './channels'
import { withPermission } from './middleware'
import {
  auditCsvFileName,
  exportAuditLogCsv,
  queryAuditLog,
  type AuditQueryOptions
} from '../services/audit'

export function registerAuditHandlers(): void {
  ipcMain.handle(IPC_CHANNELS.AUDIT_LOG_QUERY, (event, options: AuditQueryOptions) => {
    return withPermission(event, 'reports:view', () => queryAuditLog(options))
  })

  ipcMain.handle(IPC_CHANNELS.AUDIT_LOG_EXPORT_CSV, async (event, options: AuditQueryOptions) => {
    return withPermission(event, 'reports:view', async () => {
      const win = BrowserWindow.fromWebContents(event.sender)
      const result = await dialog.showSaveDialog(win!, {
        defaultPath: auditCsvFileName(),
        filters: [{ name: 'CSV Files', extensions: ['csv'] }]
      })
      if (result.canceled || !result.filePath) return { success: false, cancelled: true }

      const entries = await exportAuditLogCsv(result.filePath, options)
      return { success: true, filePath: result.filePath, entries }
    })
  })
}
