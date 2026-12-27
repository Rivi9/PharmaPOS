import { useState, useEffect, useRef, useCallback } from 'react'
import { Button } from '@renderer/components/ui/button'
import { Delete, CornerDownLeft } from 'lucide-react'
import { ScanDetector } from '@renderer/lib/scan-detector'

interface PinPadProps {
  onSubmit: (pin: string) => void
  maxLength?: number
  /** Ignore taps and keys, e.g. while the account is locked out. */
  disabled?: boolean
}

export function PinPad({
  onSubmit,
  maxLength = 6,
  disabled = false
}: PinPadProps): React.JSX.Element {
  const [pin, setPin] = useState('')

  // Refs mirror the latest values so the keydown listener can be registered once.
  // Re-registering it on every digit tears the listener down mid-keystroke and
  // silently drops keys typed during the gap.
  const pinRef = useRef(pin)
  const maxLengthRef = useRef(maxLength)
  const onSubmitRef = useRef(onSubmit)
  const disabledRef = useRef(disabled)
  useEffect(() => {
    maxLengthRef.current = maxLength
  }, [maxLength])
  useEffect(() => {
    onSubmitRef.current = onSubmit
  }, [onSubmit])
  useEffect(() => {
    disabledRef.current = disabled
  }, [disabled])

  /** Update the ref synchronously (before re-render) and the state together. */
  const applyPin = useCallback((next: string): void => {
    pinRef.current = next
    setPin(next)
  }, [])

  const handleNumber = useCallback(
    (num: string): void => {
      if (disabledRef.current) return
      if (pinRef.current.length < maxLengthRef.current) applyPin(pinRef.current + num)
    },
    [applyPin]
  )

  const handleDelete = useCallback((): void => {
    applyPin(pinRef.current.slice(0, -1))
  }, [applyPin])

  const handleClear = useCallback((): void => {
    applyPin('')
  }, [applyPin])

  const handleSubmit = useCallback((): void => {
    const current = pinRef.current
    if (current.length === 0 || disabledRef.current) return
    applyPin('')
    onSubmitRef.current(current)
  }, [applyPin])

  // Keyboard support — registered once on mount
  useEffect(() => {
    // A barcode scanned at the login screen would otherwise be keyed in as a PIN
    // and sent by its trailing Enter, burning failed logins. As in CashNumpad, the
    // first digits of a scan look like typing, so they are applied and taken back
    // when the scan is recognised. Keys typed into a text field are left alone.
    const detector = new ScanDetector()
    let pinBefore = ''
    // For the tail of a scan that began before this pad was on screen.
    let lastKeyTime = 0
    const SCANNER_THRESHOLD_MS = 30

    const handleKeyDown = (e: KeyboardEvent): void => {
      const tag = (e.target as HTMLElement | null)?.tagName?.toLowerCase() ?? ''
      if (tag === 'input' || tag === 'textarea') {
        detector.reset()
        return
      }

      // Enter never presses the button that happens to have the focus: that is
      // how a scan's Enter would press Back.
      if (e.key === 'Enter') e.preventDefault()
      if (e.repeat) return

      const sinceLast = e.timeStamp - lastKeyTime
      lastKeyTime = e.timeStamp

      const verdict = detector.key(e.key, e.timeStamp)
      if (verdict.kind === 'start') pinBefore = pinRef.current
      if (verdict.kind === 'capture' || verdict.kind === 'scan') {
        e.preventDefault()
        applyPin(pinBefore)
        return
      }
      if (e.key === 'Enter' && sinceLast < SCANNER_THRESHOLD_MS) return

      if (e.key >= '0' && e.key <= '9') {
        e.preventDefault()
        handleNumber(e.key)
      } else if (e.key === 'Backspace' || e.key === 'Delete') {
        e.preventDefault()
        handleDelete()
      } else if (e.key === 'Enter') {
        handleSubmit()
      } else if (e.key === 'Escape') {
        e.preventDefault()
        handleClear()
      }
    }

    window.addEventListener('keydown', handleKeyDown, true)
    return () => window.removeEventListener('keydown', handleKeyDown, true)
  }, [applyPin, handleNumber, handleDelete, handleClear, handleSubmit])

  const keyClass = 'h-16 w-full rounded-xl text-2xl font-semibold tabular-nums'

  return (
    <div className="flex w-full max-w-xs flex-col items-center gap-6 select-none">
      {/* PIN Display: always `maxLength` slots, so it says nothing about the stored PIN. */}
      <div
        className="flex h-6 items-center gap-4"
        role="status"
        aria-label={`${pin.length} of ${maxLength} digits entered`}
      >
        {Array.from({ length: maxLength }).map((_, i) => (
          <span
            key={i}
            data-filled={i < pin.length}
            className="size-4 rounded-full border-2 border-primary bg-transparent transition-all duration-100 data-[filled=true]:scale-110 data-[filled=true]:bg-primary"
          />
        ))}
      </div>

      {/* Number Pad */}
      <div className="grid w-full grid-cols-3 gap-3">
        {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((num) => (
          <Button
            key={num}
            variant="outline"
            className={keyClass}
            disabled={disabled}
            onClick={() => handleNumber(num)}
          >
            {num}
          </Button>
        ))}
        <Button
          variant="ghost"
          className={`${keyClass} text-lg text-muted-foreground`}
          disabled={disabled}
          onClick={handleClear}
          aria-label="Clear"
        >
          C
        </Button>
        <Button
          variant="outline"
          className={keyClass}
          disabled={disabled}
          onClick={() => handleNumber('0')}
        >
          0
        </Button>
        <Button
          variant="ghost"
          className={`${keyClass} text-muted-foreground`}
          disabled={disabled}
          onClick={handleDelete}
          aria-label="Delete last digit"
        >
          <Delete className="size-6" />
        </Button>
      </div>

      {/* Submit */}
      <Button
        className="w-full"
        size="xl"
        onClick={handleSubmit}
        disabled={disabled || pin.length === 0}
      >
        <CornerDownLeft />
        Login
      </Button>
    </div>
  )
}
