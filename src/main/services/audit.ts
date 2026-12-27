import fs from 'fs'
import { localDateString } from '../../shared/dates'
import { getDatabase, generateId } from './database'
import { logError } from './logging/logger'

export type AuditAction =
  | 'SALE_CREATED'
  | 'SALE_VOIDED'
  | 'SALE_REFUNDED'
  | 'PRODUCT_CREATED'
  | 'PRODUCT_UPDATED'
  | 'PRODUCT_DELETED'
  | 'STOCK_ADJUSTED'
  | 'STOCK_BATCH_CREATED'
  | 'STOCK_BATCH_UPDATED'
  | 'STOCK_BATCH_DELETED'
  | 'USER_CREATED'
  | 'USER_UPDATED'
  | 'USER_DELETED'
  | 'USER_LOGIN'
  | 'USER_LOGIN_FAILED'
  | 'USER_LOCKED_OUT'
  | 'USER_LOGOUT'
  | 'SHIFT_STARTED'
  | 'SHIFT_ENDED'
  | 'CASH_MOVEMENT'
  | 'SETTINGS_UPDATED'
  | 'BACKUP_CREATED'
  | 'BACKUP_RESTORED'
  | 'PRICE_CHANGED'
  | 'PRODUCTS_IMPORTED_EXCEL'
  | 'CUSTOMER_CREATED'
  | 'CUSTOMER_UPDATED'
  | 'CUSTOMER_ERASED'
  | 'CATEGORY_CREATED'
  | 'CATEGORY_UPDATED'
  | 'CATEGORY_DELETED'
  | 'SUPPLIER_CREATED'
  | 'SUPPLIER_UPDATED'
  | 'SUPPLIER_DELETED'

export type AuditEntityType =
  | 'sale'
  | 'product'
  | 'stock_batch'
  | 'user'
  | 'shift'
  | 'setting'
  | 'backup'
  | 'customer'
  | 'category'
  | 'supplier'
  | 'system'

export interface AuditLogEntry {
  id: string
  timestamp: string
  user_id: string | null
  user_name: string | null
  action: AuditAction
  entity_type: AuditEntityType
  entity_id: string | null
  details: string | null
}

export interface LogAuditParams {
  userId?: string
  userName?: string
  action: AuditAction
  entityType: AuditEntityType
  entityId?: string
  details?: Record<string, unknown>
}

/**
 * Append-only audit log entry. Never call UPDATE or DELETE on audit_log.
 */
export function logAudit(params: LogAuditParams): void {
  const db = getDatabase()

  const insert = (userId: string | null, details: Record<string, unknown> | undefined): void => {
    db.prepare(
      `INSERT INTO audit_log (id, timestamp, user_id, user_name, action, entity_type, entity_id, details)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      generateId(),
      // Stored as ISO-8601 UTC to match every other table. datetime('now') yields
      // "YYYY-MM-DD HH:MM:SS", which JS parses as *local* time and rendered 5.5h early.
      new Date().toISOString(),
      userId,
      params.userName ?? resolveUserName(params.userId),
      params.action,
      params.entityType,
      params.entityId ?? null,
      details ? JSON.stringify(details) : null
    )
  }

  try {
    insert(params.userId ?? null, params.details)
  } catch (error) {
    // audit_log.user_id has an FK to users(id). A stale or unknown id used to make the
    // whole entry disappear silently. Keep the record — attribute it as unknown instead.
    try {
      insert(null, { ...(params.details ?? {}), claimed_user_id: params.userId ?? null })
      logError('Audit entry written without an actor — user id was not valid', error as Error, {
        action: params.action,
        claimed_user_id: params.userId
      })
    } catch (fallbackError) {
      // Auditing must never crash the operation, but the loss must be diagnosable.
      logError('AUDIT WRITE FAILED — entry lost', fallbackError as Error, {
        action: params.action,
        entityType: params.entityType,
        entityId: params.entityId
      })
    }
  }
}

/** Fill in the display name so entries do not render as "system". */
function resolveUserName(userId?: string): string | null {
  if (!userId) return null
  try {
    const row = getDatabase().prepare('SELECT full_name FROM users WHERE id = ?').get(userId) as
      | { full_name: string }
      | undefined
    return row?.full_name ?? null
  } catch {
    return null
  }
}

export interface AuditQueryOptions {
  startDate?: string
  endDate?: string
  userId?: string
  action?: AuditAction
  entityType?: AuditEntityType
  /** Words that must all appear somewhere in the entry, in any order. */
  search?: string
  limit?: number
  offset?: number
}

/**
 * An entry as one line of text to search, the way the screen shows it: a missing
 * user reads "system", and the details lose their JSON quotes so that typing
 * `reason: damaged` finds `"reason":"Damaged"`.
 */
const SEARCH_TEXT = `(COALESCE(user_name, 'system') || ' ' || action || ' ' || entity_type || ' ' ||
  COALESCE(entity_id, '') || ' ' || REPLACE(COALESCE(details, ''), '"', ''))`

function auditFilter(options: AuditQueryOptions): { conditions: string[]; params: unknown[] } {
  const conditions: string[] = []
  const params: unknown[] = []

  if (options.startDate) {
    conditions.push('timestamp >= ?')
    params.push(options.startDate)
  }
  if (options.endDate) {
    conditions.push('timestamp <= ?')
    params.push(options.endDate)
  }
  if (options.userId) {
    conditions.push('user_id = ?')
    params.push(options.userId)
  }
  if (options.action) {
    conditions.push('action = ?')
    params.push(options.action)
  }
  if (options.entityType) {
    conditions.push('entity_type = ?')
    params.push(options.entityType)
  }
  for (const word of (options.search ?? '').replaceAll('"', '').split(/\s+/).filter(Boolean)) {
    conditions.push(`${SEARCH_TEXT} LIKE ? ESCAPE '\\'`)
    params.push(`%${word.replace(/[\\%_]/g, '\\$&')}%`)
  }

  return { conditions, params }
}

const whereClause = (conditions: string[]): string =>
  conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''

export function queryAuditLog(options: AuditQueryOptions = {}): {
  entries: AuditLogEntry[]
  total: number
} {
  const db = getDatabase()
  const { conditions, params } = auditFilter(options)
  const where = whereClause(conditions)
  const limit = options.limit ?? 100
  const offset = options.offset ?? 0

  const total = (
    db.prepare(`SELECT COUNT(*) as count FROM audit_log ${where}`).get(...params) as {
      count: number
    }
  ).count

  // `id` breaks ties: entries written in the same millisecond had no fixed order,
  // so one could show on two pages and its neighbour on neither.
  const entries = db
    .prepare(`SELECT * FROM audit_log ${where} ORDER BY timestamp DESC, id DESC LIMIT ? OFFSET ?`)
    .all(...params, limit, offset) as AuditLogEntry[]

  return { entries, total }
}

// ── CSV export ────────────────────────────────────────────────────────────────

const EXPORT_BATCH = 1000

export function auditCsvFileName(): string {
  return `audit-log-${localDateString()}.csv`
}

/** `YYYY-MM-DD HH:MM:SS` on the shop's clock, which a spreadsheet reads as a date. */
function localTimestamp(stored: string): string {
  // Entries from before logAudit wrote ISO have SQLite's zone-less UTC.
  const at = new Date(stored.includes('T') ? stored : `${stored.replace(' ', 'T')}Z`)
  if (Number.isNaN(at.getTime())) return stored
  const time = [at.getHours(), at.getMinutes(), at.getSeconds()]
  return `${localDateString(at)} ${time.map((n) => String(n).padStart(2, '0')).join(':')}`
}

const csvLine = (cells: string[]): string =>
  cells.map((cell) => `"${cell.replace(/"/g, '""')}"`).join(',') + '\n'

/**
 * Write every matching entry to `filePath`, newest first; returns how many.
 *
 * It used to stop at 10,000 without saying so. Read and written a batch at a
 * time, so a log of any size neither fills the memory nor freezes the till. Each
 * batch starts where the last one ended rather than at an offset, so entries
 * logged meanwhile (the till is still selling) cannot shift the rest along and
 * repeat or skip one.
 */
export async function exportAuditLogCsv(
  filePath: string,
  options: AuditQueryOptions = {}
): Promise<number> {
  const db = getDatabase()
  const { conditions, params } = auditFilter(options)
  const first = db.prepare(
    `SELECT * FROM audit_log ${whereClause(conditions)}
     ORDER BY timestamp DESC, id DESC LIMIT ${EXPORT_BATCH}`
  )
  const next = db.prepare(
    `SELECT * FROM audit_log ${whereClause([...conditions, '(timestamp, id) < (?, ?)'])}
     ORDER BY timestamp DESC, id DESC LIMIT ${EXPORT_BATCH}`
  )

  const file = await fs.promises.open(filePath, 'w')
  let written = 0
  try {
    await file.appendFile(
      csvLine(['Timestamp', 'User', 'Action', 'Entity Type', 'Entity ID', 'Details'])
    )
    let batch = first.all(...params) as AuditLogEntry[]
    while (batch.length > 0) {
      await file.appendFile(
        batch
          .map((e) =>
            csvLine([
              localTimestamp(e.timestamp),
              e.user_name ?? '',
              e.action,
              e.entity_type,
              e.entity_id ?? '',
              e.details ?? ''
            ])
          )
          .join('')
      )
      written += batch.length
      const last = batch[batch.length - 1]
      batch = next.all(...params, last.timestamp, last.id) as AuditLogEntry[]
    }
  } catch (error) {
    // Half an audit log looks exactly like a whole one.
    await file.close()
    await fs.promises.rm(filePath, { force: true })
    throw error
  }
  await file.close()
  return written
}
