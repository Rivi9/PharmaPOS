import * as React from 'react'
import { Minus, Plus } from 'lucide-react'
import { Input } from '@renderer/components/ui/input'
import { Button } from '@renderer/components/ui/button'
import { cn } from '@renderer/lib/utils'

/**
 * Numeric field for the touchscreen.
 *
 * `<input type="number">` cannot be given a caret position — `setSelectionRange`
 * throws on it — so a tap left the caret wherever the finger landed, often
 * before the digits, and typing "5" into "1" gave "51" or "15" at random. This
 * is a text input with a numeric keypad hint that always puts the caret at the
 * end on focus and on every tap, and only accepts digits (and one decimal point
 * when `decimal`).
 *
 * The value is a string, like a native input; parse it at the call site.
 */
export interface NumberInputProps extends Omit<
  React.ComponentProps<'input'>,
  'type' | 'inputMode' | 'onChange' | 'value'
> {
  value: string | number
  onValueChange: (value: string) => void
  /** Allow one decimal point (money, fractional stock). */
  decimal?: boolean
  /** Allow a leading minus (stock adjustments). */
  allowNegative?: boolean
}

function caretToEnd(el: HTMLInputElement): void {
  const end = el.value.length
  try {
    el.setSelectionRange(end, end)
  } catch {
    // Not focusable any more (unmounted between frames).
  }
}

/** For focus, which comes before the browser places the caret from the tap. */
function caretToEndNextFrame(el: HTMLInputElement): void {
  const { selectionStart, selectionEnd } = el
  requestAnimationFrame(() => {
    // Text selected since the tap (Ctrl+A) is about to be replaced. Dropping the
    // selection made the new digits join the old ones: 10 retyped as 3 gave 103.
    const selected = el.selectionStart !== el.selectionEnd
    if (selected && (el.selectionStart !== selectionStart || el.selectionEnd !== selectionEnd)) {
      return
    }
    caretToEnd(el)
  })
}

export const NumberInput = React.forwardRef<HTMLInputElement, NumberInputProps>(
  function NumberInput(
    {
      value,
      onValueChange,
      decimal = false,
      allowNegative = false,
      className,
      onFocus,
      onClick,
      ...props
    },
    ref
  ) {
    const pattern = React.useMemo(
      () => new RegExp(`^${allowNegative ? '-?' : ''}\\d*${decimal ? '(\\.\\d*)?' : ''}$`),
      [decimal, allowNegative]
    )

    return (
      <Input
        ref={ref}
        type="text"
        inputMode={decimal ? 'decimal' : 'numeric'}
        autoComplete="off"
        value={value}
        onChange={(e) => {
          const next = e.target.value.replace(/,/g, '')
          if (pattern.test(next)) onValueChange(next)
        }}
        onFocus={(e) => {
          caretToEndNextFrame(e.currentTarget)
          onFocus?.(e)
        }}
        // The last event of a tap, with the caret already placed. Waiting for the
        // next frame here let a quick Backspace on a slow till land before the
        // digits and delete nothing: 1 retyped as 12 became 112.
        onClick={(e) => {
          caretToEnd(e.currentTarget)
          onClick?.(e)
        }}
        className={cn('tabular-nums', className)}
        {...props}
      />
    )
  }
)

export interface QuantityStepperProps {
  value: number
  onChange: (value: number) => void
  min?: number
  max?: number
  size?: 'default' | 'lg'
  className?: string
  'aria-label'?: string
  /** Typed past `max`; the value is held at max. */
  onExceedMax?: (attempted: number) => void
}

/** A typed quantity is applied after this long without a key. */
const TYPING_PAUSE_MS = 500

/**
 * − [qty] + for the cart and stock screens. Typing is allowed in the middle box;
 * an empty or out-of-range entry snaps back to the last valid value on blur.
 *
 * A typed number is applied on Enter, on leaving the box, or after a pause, never
 * key by key: the "1" of "12" is not a quantity, and the first digits of a
 * barcode scanned into the box are not one either. The pause is for screens whose
 * button waits for a quantity (Refund): it has to come alive while the cashier is
 * still in the box, or their first tap on it is lost.
 */
export function QuantityStepper({
  value,
  onChange,
  min = 1,
  max,
  size = 'default',
  className,
  'aria-label': ariaLabel = 'Quantity',
  onExceedMax
}: QuantityStepperProps): React.JSX.Element {
  const [draft, setDraft] = React.useState(String(value))
  React.useEffect(() => setDraft(String(value)), [value])
  const pause = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  React.useEffect(() => () => clearTimeout(pause.current), [])

  const clamp = (n: number): number => Math.max(min, max !== undefined ? Math.min(max, n) : n)
  const commit = (raw: string): void => {
    clearTimeout(pause.current)
    const n = parseInt(raw, 10)
    // Unchanged is left alone even when it is over `max`: stock can drop after
    // the line was added, and just passing through the box must not change it.
    if (Number.isNaN(n) || n === value) {
      setDraft(String(value))
      return
    }
    const next = clamp(n)
    if (max !== undefined && n > max) onExceedMax?.(n)
    setDraft(String(next))
    if (next !== value) onChange(next)
  }
  // The pause timer outlives the render that started it.
  const commitRef = React.useRef(commit)
  React.useEffect(() => {
    commitRef.current = commit
  })

  const big = size === 'lg'
  return (
    <div
      className={cn(
        'inline-flex items-stretch overflow-hidden rounded-lg border bg-background',
        className
      )}
    >
      <Button
        type="button"
        variant="ghost"
        size={big ? 'icon-lg' : 'icon'}
        className="rounded-none"
        aria-label="Decrease"
        disabled={value <= min}
        onClick={() => onChange(clamp(value - 1))}
      >
        <Minus />
      </Button>
      <NumberInput
        aria-label={ariaLabel}
        value={draft}
        onValueChange={(raw) => {
          setDraft(raw)
          clearTimeout(pause.current)
          // An emptied box or a 0 is on its way to another number; leave it.
          if (!(parseInt(raw, 10) >= min)) return
          pause.current = setTimeout(() => commitRef.current(raw), TYPING_PAUSE_MS)
        }}
        onBlur={(e) => commit(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
        }}
        className={cn(
          'rounded-none border-0 border-x text-center font-semibold shadow-none focus-visible:ring-0',
          big ? 'h-14 w-20 text-xl' : 'h-12 w-16 text-lg'
        )}
      />
      <Button
        type="button"
        variant="ghost"
        size={big ? 'icon-lg' : 'icon'}
        className="rounded-none"
        aria-label="Increase"
        disabled={max !== undefined && value >= max}
        onClick={() => onChange(clamp(value + 1))}
      >
        <Plus />
      </Button>
    </div>
  )
}
