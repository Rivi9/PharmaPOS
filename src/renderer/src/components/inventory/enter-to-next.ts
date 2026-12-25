import type * as React from 'react'

/**
 * For fields a barcode scanner types into (barcode, batch number): its trailing
 * Enter moves to the next field instead of submitting a half-filled form.
 */
export function enterMovesToNextField(event: React.KeyboardEvent<HTMLInputElement>): void {
  if (event.key !== 'Enter') return
  event.preventDefault()
  const fields = Array.from(
    event.currentTarget.form?.querySelectorAll<HTMLElement>(
      'input:not([aria-hidden]):not(:disabled), textarea, button[role="combobox"], button[role="switch"]'
    ) ?? []
  )
  fields[fields.indexOf(event.currentTarget) + 1]?.focus()
}
