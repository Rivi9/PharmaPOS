import { useEffect, useRef } from 'react'
import { Delete } from 'lucide-react'
import { Button } from '@renderer/components/ui/button'
import { ScanDetector } from '@renderer/lib/scan-detector'
import { cn } from '@renderer/lib/utils'

interface CashNumpadProps {
  /** Current numeric string (e.g. "1234.50") */
  value: string
  /** Called with the new value after each key press */
  onChange: (newValue: string) => void
  /** Called when the user presses Enter on the keyboard */
  onSubmit?: () => void
  /** Extra classes applied to every numpad button */
  buttonClassName?: string
  /** Extra classes for the grid wrapper (width, gap). */
  className?: string
}

const KEYS = ['7', '8', '9', '4', '5', '6', '1', '2', '3', '.', '0', 'backspace'] as const

/**
 * 12-button cash numpad (3×4 grid: 7-9 / 4-6 / 1-3 / . 0 ⌫).
 *
 * Keys are 64px tall: this is the most-tapped control on the till, used
 * standing up, often with a gloved or wet finger. Digit buttons are named by
 * their digit alone (E2E tests and the driver click `name: '5', exact: true`),
 * so they must never get an aria-label or extra text.
 *
 * Touch: click any button.
 * Keyboard: digits, `.`, Backspace / Delete are captured globally
 *   — but only when the active element is NOT an <input> or <textarea>,
 *   so sibling text fields (Notes, Customer name, etc.) still work normally.
 *   A barcode scanned while it is on screen changes nothing and submits nothing.
 */
export function CashNumpad({
  value,
  onChange,
  onSubmit,
  buttonClassName,
  className
}: CashNumpadProps): React.JSX.Element {
  // Refs so the single keydown listener always sees the latest values
  const valueRef = useRef(value)
  const onChangeRef = useRef(onChange)
  const onSubmitRef = useRef(onSubmit)
  useEffect(() => {
    valueRef.current = value
  }, [value])
  useEffect(() => {
    onChangeRef.current = onChange
  }, [onChange])
  useEffect(() => {
    onSubmitRef.current = onSubmit
  }, [onSubmit])

  /** Apply one key press and call onChange with the resulting string. */
  const applyKey = (key: string, current: string): string | null => {
    if (key === 'backspace') return current.slice(0, -1)
    if (key === '.') {
      if (current.includes('.')) return null // already has decimal
      return current + '.'
    }
    // Digit — enforce max 2 decimal places
    const dotIndex = current.indexOf('.')
    if (dotIndex !== -1 && current.length - dotIndex > 2) return null
    return current + key
  }

  // Register keyboard listener once; use refs to stay up-to-date
  useEffect(() => {
    // A barcode scanner is a keyboard. Radix autofocuses the dialog's first
    // button — not an input — so scanned digits used to land in the cash field
    // and the scanner's trailing Enter committed the sale instantly with the
    // barcode as the amount tendered. The first digits of a scan cannot be told
    // from typing, so they are applied and taken back when the scan is recognised.
    const detector = new ScanDetector()
    let valueBefore = ''
    let undone = false
    // For the tail of a scan that began before this numpad was on screen.
    let lastKeyTime = 0
    const SCANNER_THRESHOLD_MS = 30

    const handleKeyDown = (e: KeyboardEvent): void => {
      // Don't intercept when a text input / textarea is focused
      const tag = (e.target as HTMLElement | null)?.tagName?.toLowerCase() ?? ''
      if (tag === 'input' || tag === 'textarea') {
        detector.reset()
        return
      }

      // Enter never presses the numpad key that was tapped last.
      if (e.key === 'Enter') e.preventDefault()
      // Ignore OS key-repeat, which could otherwise fire submit repeatedly.
      if (e.repeat) return

      const sinceLast = e.timeStamp - lastKeyTime
      lastKeyTime = e.timeStamp

      const verdict = detector.key(e.key, e.timeStamp)
      if (verdict.kind === 'start') {
        // Digits just before a scan may be its first ones, after a pause. An amount
        // that has to be keyed again is safer than one with a barcode in it.
        if (!verdict.joined) valueBefore = valueRef.current
        undone = false
      }
      if (verdict.kind === 'capture' || verdict.kind === 'scan') {
        e.preventDefault()
        if (!undone) onChangeRef.current(valueBefore)
        undone = true
        return
      }

      if (e.key === 'Enter') {
        if (sinceLast >= SCANNER_THRESHOLD_MS) onSubmitRef.current?.()
        return
      }

      let key: string | null = null
      if (/^\d$/.test(e.key)) key = e.key
      else if (e.key === '.') key = '.'
      else if (e.key === 'Backspace' || e.key === 'Delete') key = 'backspace'

      if (key === null) return

      e.preventDefault()
      const next = applyKey(key, valueRef.current)
      if (next !== null) onChangeRef.current(next)
    }

    // Capture phase: the till's scanner hook stops a scan's keys from going any
    // further, and this has to see them to take the first digits back.
    window.addEventListener('keydown', handleKeyDown, true)
    return () => window.removeEventListener('keydown', handleKeyDown, true)
  }, []) // empty deps: register once on mount

  const handleClick = (key: string): void => {
    const next = applyKey(key, valueRef.current)
    if (next !== null) onChangeRef.current(next)
  }

  return (
    <div className={cn('grid grid-cols-3 gap-2.5 select-none', className)}>
      {KEYS.map((key) =>
        key === 'backspace' ? (
          <Button
            key={key}
            type="button"
            variant="secondary"
            aria-label="Backspace"
            className={cn('h-16 rounded-xl', buttonClassName)}
            onClick={() => handleClick(key)}
          >
            <Delete className="size-6" />
          </Button>
        ) : (
          <Button
            key={key}
            type="button"
            variant="outline"
            className={cn('h-16 rounded-xl text-2xl font-semibold tabular-nums', buttonClassName)}
            onClick={() => handleClick(key)}
          >
            {key}
          </Button>
        )
      )}
    </div>
  )
}
