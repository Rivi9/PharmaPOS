/** An open shift, as a manager sees it (`window.electron.shifts.listOpen`). */
export interface OpenShift {
  id: string
  user_id: string
  user_name: string
  /** False once the cashier's account has been deactivated. */
  user_active: boolean
  opening_cash: number
  /** ISO 8601 with a zone, so `new Date()` reads it correctly. */
  started_at: string
  /** What the drawer should hold now: float, cash sales and cash in, less cash out. */
  expected_cash: number
  /** The caller's own shift, which is closed from End Shift instead. */
  is_own: boolean
}
