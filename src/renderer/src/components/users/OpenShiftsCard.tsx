import { useState } from 'react'
import { Clock } from 'lucide-react'
import { toast } from 'sonner'
import { Badge } from '@renderer/components/ui/badge'
import { Button } from '@renderer/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@renderer/components/ui/dialog'
import { Field, FieldError, FieldLabel } from '@renderer/components/ui/field'
import { Input } from '@renderer/components/ui/input'
import { NumberInput } from '@renderer/components/common/number-input'
import { useSettingsStore } from '@renderer/stores/settingsStore'
import { formatCurrency } from '@renderer/lib/calculations'
import { ipcErrorMessage } from '@renderer/lib/ipc-error'
import { formatDisplayDateTime } from '../../../../shared/dates'
import type { OpenShift } from '../../../../shared/shifts'

interface OpenShiftsCardProps {
  /** Shifts other people left open. The viewer's own is closed from End Shift. */
  shifts: OpenShift[]
  onClosed: () => void
}

/** Lets a manager or admin close a shift whose cashier has gone home. */
export function OpenShiftsCard({
  shifts,
  onClosed
}: OpenShiftsCardProps): React.JSX.Element | null {
  const currencySymbol = useSettingsStore((s) => s.settings.currency_symbol)
  const [closing, setClosing] = useState<OpenShift | null>(null)
  const [counted, setCounted] = useState('')
  const [reason, setReason] = useState('')
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)

  if (shifts.length === 0) return null

  const openFor = (shift: OpenShift): void => {
    setClosing(shift)
    setCounted('')
    setReason('')
    setError('')
  }

  const handleClose = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault()
    if (!closing || saving) return
    // A lone "." is not a count, and an empty drawer has to be typed as 0.
    if (!/\d/.test(counted)) return setError('Enter the cash counted in the drawer')
    if (!reason.trim()) return setError('Enter the reason for closing this shift')
    setSaving(true)
    setError('')
    try {
      const { cashDifference } = await window.electron.shifts.closeForUser({
        shiftId: closing.id,
        closingCash: parseFloat(counted),
        reason
      })
      const amount = formatCurrency(Math.abs(cashDifference), currencySymbol)
      toast.success(`${closing.user_name}'s shift is closed`, {
        description:
          Math.abs(cashDifference) < 0.01
            ? 'The drawer is balanced.'
            : `The drawer is ${amount} ${cashDifference > 0 ? 'over' : 'short'}.`
      })
      setClosing(null)
      onClosed()
    } catch (err) {
      setError(ipcErrorMessage(err, 'The shift could not be closed'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <section
      aria-labelledby="open-shifts-title"
      className="rounded-2xl border border-warning/30 bg-card shadow-xs"
    >
      <h2
        id="open-shifts-title"
        className="flex items-center gap-2 border-b px-5 py-3 text-lg font-semibold"
      >
        <Clock className="size-5 text-warning" />
        Shifts still open
      </h2>
      <ul className="divide-y">
        {shifts.map((shift) => (
          <li key={shift.id} className="flex flex-wrap items-center gap-x-6 gap-y-2 px-5 py-3">
            <div className="min-w-0 flex-1">
              <p className="flex flex-wrap items-center gap-2 text-base font-medium">
                {shift.user_name}
                {!shift.user_active && <Badge variant="secondary">Deactivated</Badge>}
              </p>
              <p className="text-sm text-muted-foreground">
                Since {formatDisplayDateTime(shift.started_at)}
              </p>
            </div>
            <p className="text-base tabular-nums">
              <span className="text-muted-foreground">Expected cash </span>
              <span className="font-semibold">
                {formatCurrency(shift.expected_cash, currencySymbol)}
              </span>
            </p>
            <Button variant="outline" onClick={() => openFor(shift)}>
              Close shift
            </Button>
          </li>
        ))}
      </ul>

      <Dialog open={closing !== null} onOpenChange={(open) => !open && setClosing(null)}>
        <DialogContent keepOpenOnOutsideClick className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle className="text-xl">Close {closing?.user_name}&apos;s shift</DialogTitle>
            <DialogDescription className="text-base">
              Count the drawer first. The audit log will show that you closed it.
            </DialogDescription>
          </DialogHeader>
          <form className="flex flex-col gap-5" onSubmit={handleClose}>
            <p className="flex justify-between rounded-lg bg-muted px-4 py-3 text-base">
              <span className="text-muted-foreground">Expected cash</span>
              <span className="font-semibold tabular-nums">
                {formatCurrency(closing?.expected_cash ?? 0, currencySymbol)}
              </span>
            </p>
            <Field>
              <FieldLabel htmlFor="open-shift-count">Cash counted</FieldLabel>
              <NumberInput
                id="open-shift-count"
                decimal
                autoFocus
                placeholder="0.00"
                value={counted}
                onValueChange={(value) => {
                  setCounted(value)
                  setError('')
                }}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="open-shift-reason">Reason</FieldLabel>
              <Input
                id="open-shift-reason"
                placeholder="e.g. Went home without ending the shift"
                value={reason}
                onChange={(event) => {
                  setReason(event.target.value)
                  setError('')
                }}
              />
            </Field>
            <FieldError className="text-base font-medium">{error || null}</FieldError>
            <DialogFooter className="gap-3">
              <Button
                type="button"
                variant="outline"
                size="lg"
                className="flex-1"
                onClick={() => setClosing(null)}
              >
                Cancel
              </Button>
              <Button type="submit" size="lg" className="flex-1" disabled={saving}>
                Close shift
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </section>
  )
}
