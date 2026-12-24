import { useEffect, useRef } from 'react'
import { ScanDetector, SCAN_IDLE_MS } from '@renderer/lib/scan-detector'
import { isTextField, openDialogCount, type TextField } from '@renderer/lib/focus'

/** A text field as it was before the first key of a possible scan. */
interface FieldSnapshot {
  field: TextField
  value: string
  start: number
  end: number
}

function takeSnapshot(el: Element | null): FieldSnapshot | null {
  if (!isTextField(el) || el.readOnly || el.disabled) return null
  const end = el.value.length
  return {
    field: el,
    value: el.value,
    // null on input types that have no caret position (type="number").
    start: el.selectionStart ?? end,
    end: el.selectionEnd ?? end
  }
}

/** Set a field's text the way typing does, so React sees the change. */
function writeField(field: TextField, value: string, start: number, end: number): void {
  if (!field.isConnected || field.value === value) return
  const proto =
    field instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype
  // React shadows `value` on the element itself and ignores writes made there.
  Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(field, value)
  field.dispatchEvent(new Event('input', { bubbles: true }))
  try {
    field.setSelectionRange(start, end)
  } catch {
    // This input type has no caret position.
  }
}

/**
 * Recognises a barcode scan wherever the focus is and hands the code to `onScan`.
 *
 * The scanner types into whatever has focus. After a tap on "+" its Enter pressed
 * that button again; in a quantity box the barcode became the quantity; with
 * focus nowhere the scan was lost. This listens ahead of the page (capture phase
 * on window) and takes the keys of a scan out of the way.
 *
 * The first three keys cannot be told from typing, so they are let through and
 * the field is put back as soon as the fourth arrives. Holding every key back
 * instead would delay all typing on the till to protect it from scans.
 *
 * Mount it only on the till: other screens scan straight into their own fields.
 */
export function useBarcodeScanner(
  onScan: (code: string) => void,
  scanBox: React.RefObject<HTMLInputElement | null>
): void {
  const onScanRef = useRef(onScan)
  useEffect(() => {
    onScanRef.current = onScan
  })

  useEffect(() => {
    const detector = new ScanDetector()
    let before: FieldSnapshot | null = null
    /** Text taken out of a run that has not ended in Enter yet. */
    let taken = ''
    let idleTimer: ReturnType<typeof setTimeout> | undefined

    const undo = (): void => {
      if (before) writeField(before.field, before.value, before.start, before.end)
    }

    /**
     * Scanner speed but no Enter: not a scan (an on-screen keyboard or a text
     * expander), or its Enter was lost. Give the text back rather than drop it,
     * but on the till itself only to the scan box: the other fields there are
     * quantities, and nobody types those this fast.
     */
    const giveBack = (): void => {
      clearTimeout(idleTimer)
      if (!taken) return
      const text = taken
      taken = ''
      if (openDialogCount() === 0 && before?.field !== scanBox.current) {
        scanBox.current?.focus()
        before = takeSnapshot(scanBox.current)
      }
      if (!before) return
      const { field, value, start, end } = before
      const caret = start + text.length
      writeField(field, value.slice(0, start) + text + value.slice(end), caret, caret)
    }

    const handleKeyDown = (event: KeyboardEvent): void => {
      const plain =
        !event.repeat && !event.isComposing && !event.ctrlKey && !event.altKey && !event.metaKey
      const verdict = detector.key(plain ? event.key : 'Unidentified', event.timeStamp)

      if (verdict.kind === 'start' || verdict.kind === 'pass') {
        giveBack()
        if (verdict.kind === 'start') before = takeSnapshot(document.activeElement)
        // A code with an early space would press a focused button.
        else if (event.key === ' ' && plain && !isTextField(document.activeElement)) {
          event.preventDefault()
        }
        return
      }

      event.preventDefault()
      // Listeners on window in this same phase (CashNumpad) still get it.
      event.stopPropagation()
      clearTimeout(idleTimer)
      undo()
      if (verdict.kind === 'capture') {
        taken = detector.text
        idleTimer = setTimeout(giveBack, SCAN_IDLE_MS)
      } else {
        taken = ''
        before = null
        onScanRef.current(verdict.code)
      }
    }

    window.addEventListener('keydown', handleKeyDown, true)
    return () => {
      clearTimeout(idleTimer)
      window.removeEventListener('keydown', handleKeyDown, true)
    }
  }, [scanBox])
}
