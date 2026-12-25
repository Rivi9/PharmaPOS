/**
 * Local calendar dates, not UTC ones.
 *
 * M21: `new Date().toISOString().split('T')[0]` yields the **UTC** date. The shop
 * runs at UTC+5:30, so stock received at 02:00 local was dated the previous day,
 * and every date-bounded report shifted its boundary by 5h30m — a monthly VAT
 * return excluded 00:00–05:29 on the first of the month and included it in the
 * next one. Sales are stored as full ISO timestamps and compared with SQLite's
 * `date(created_at)`, which reads them as UTC, so the two disagreed by design.
 *
 * Everything a human calls "a date" — a received date, an expiry, a report
 * boundary, today — has to be the local calendar date.
 *
 * The other half of the file reads stored values back: `parseStoredDate` for the
 * three shapes the database holds, `formatDisplayDate` / `formatDisplayDateTime`
 * for showing them, and `utcBoundsOfLocalDays` for querying them.
 */

/** `YYYY-MM-DD` in the machine's own timezone. */
export function localDateString(date: Date = new Date()): string {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/** Local date `days` before or after today. Negative goes back. */
export function localDateOffset(days: number, from: Date = new Date()): string {
  const date = new Date(from)
  date.setDate(date.getDate() + days)
  return localDateString(date)
}

/**
 * Whole days from today until `isoDate`, on the local calendar.
 *
 * Comparing a parsed UTC midnight against local midnight made every countdown a
 * day optimistic, so "expires today" never appeared (L9).
 */
export function daysUntil(isoDate: string, from: Date = new Date()): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(isoDate ?? '')
  if (!match) return null
  const target = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
  const today = new Date(from.getFullYear(), from.getMonth(), from.getDate())
  return Math.round((target.getTime() - today.getTime()) / 86_400_000)
}

/**
 * A date or timestamp as the database stores it, as a real instant.
 *
 * Three shapes are in use, and `new Date()` gets two of them wrong:
 * - `2026-12-24T18:29:00.000Z` — written by the app; an instant.
 * - `2026-12-24 18:29:00` — SQLite's `datetime('now')`; UTC, with nothing to say
 *   so. `new Date()` reads it as LOCAL, 5h30m early in Colombo.
 * - `2026-12-24` — a local calendar date (an expiry, a report boundary).
 *   `new Date()` reads it as UTC midnight, the day before west of UTC.
 *
 * Null for anything else.
 */
export function parseStoredDate(value: string | null | undefined): Date | null {
  const text = (value ?? '').trim()
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text)
  if (day) return new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3]))
  if (!/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(text)) return null
  const iso = text.replace(' ', 'T')
  const date = new Date(/(?:Z|[+-]\d{2}:?\d{2})$/i.test(iso) ? iso : `${iso}Z`)
  return Number.isNaN(date.getTime()) ? null : date
}

// Spelled out rather than left to toLocaleString: the till's Windows locale
// decided what that printed, so the app showed 12/24/2026, 24/12/2026 and
// Dec 24, 2026 on different screens.
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/**
 * The one way the app shows a date: `24 Dec 2026`, in local time.
 *
 * Takes any stored value (see `parseStoredDate`) or a Date. Nothing stored gives
 * `''`, so a caller can write `formatDisplayDate(x) || 'N/A'`; text that is not a
 * date comes back unchanged rather than as "Invalid Date".
 */
export function formatDisplayDate(value: string | Date | null | undefined): string {
  const date = value instanceof Date ? value : parseStoredDate(value)
  if (!date || Number.isNaN(date.getTime())) return typeof value === 'string' ? value : ''
  return `${date.getDate()} ${MONTHS[date.getMonth()]} ${date.getFullYear()}`
}

/**
 * The one way the app shows a date with its time: `24 Dec 2026, 11:59 PM`, local.
 *
 * Same inputs as `formatDisplayDate`. A bare `YYYY-MM-DD` has no time to show, so
 * it prints as the date alone, not as "12:00 AM".
 */
export function formatDisplayDateTime(
  value: string | Date | null | undefined,
  options: { seconds?: boolean } = {}
): string {
  const day = formatDisplayDate(value)
  const date = value instanceof Date ? value : parseStoredDate(value)
  if (!date || Number.isNaN(date.getTime())) return day
  if (typeof value === 'string' && value.trim().length === 10) return day
  const hours = date.getHours()
  const minutes = String(date.getMinutes()).padStart(2, '0')
  const seconds = options.seconds ? `:${String(date.getSeconds()).padStart(2, '0')}` : ''
  return `${day}, ${hours % 12 || 12}:${minutes}${seconds} ${hours < 12 ? 'AM' : 'PM'}`
}

/** Every local date from `start` to `end`, both included. */
export function localDaysBetween(start: string, end: string): string[] {
  const from = parseStoredDate(start)
  const to = parseStoredDate(end)
  if (!from || !to) return []
  const last = localDateString(to)
  const days: string[] = []
  // Stepped by calendar day, not by 24 hours, so a clock change cannot skip one.
  for (let i = 0; ; i++) {
    const day = localDateOffset(i, from)
    if (day > last) return days
    days.push(day)
  }
}

/**
 * The UTC instants a run of local days covers, `from` inclusive to `to`
 * exclusive, as `YYYY-MM-DDTHH:MM:SS`.
 *
 * `date(created_at, 'localtime') BETWEEN ? AND ?` is right but has to convert
 * every row in the table, because no index can answer it. A range on the stored
 * text can use the index on `created_at`. No `.000Z`: local midnight is always a
 * whole second, and without the suffix the bound compares correctly with a stored
 * timestamp that has one and with one that does not.
 */
export function utcBoundsOfLocalDays(start: string, end: string): { from: string; to: string } {
  const first = parseStoredDate(start)
  const last = parseStoredDate(end)
  if (!first || !last) throw new Error(`Not a date range: ${start} to ${end}`)
  const midnight = (d: Date, days: number): string =>
    new Date(d.getFullYear(), d.getMonth(), d.getDate() + days).toISOString().slice(0, 19)
  return { from: midnight(first, 0), to: midnight(last, 1) }
}
