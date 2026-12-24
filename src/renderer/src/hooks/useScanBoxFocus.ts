import { useEffect } from 'react'
import { isTextField, openDialogCount } from '@renderer/lib/focus'

/** Radix gives focus back to a dialog's opener just after removing the dialog. */
const SETTLE_MS = 50

/**
 * Keeps the scan box the place where typing lands on the till.
 *
 * Focus used to stay wherever the last tap left it, or fall to the page body when
 * the focused button went away with a finished sale, a held cart or a removed
 * line. Whatever was typed next went nowhere. After a tap, a closed dialog or
 * focus lost to nothing, this puts it back, unless the cashier is in another
 * field, a dialog is open, or they are moving between buttons with Tab.
 */
export function useScanBoxFocus(scanBox: React.RefObject<HTMLInputElement | null>): void {
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    let tabbing = false

    const settle = (): void => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        const active = document.activeElement
        if (openDialogCount() > 0 || isTextField(active)) return
        if (tabbing && active !== document.body) return
        scanBox.current?.focus({ preventScroll: true })
      }, SETTLE_MS)
    }

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Tab') tabbing = true
    }
    const onPointerDown = (): void => {
      tabbing = false
    }
    const onFocusOut = (event: FocusEvent): void => {
      if (event.relatedTarget === null) settle()
    }

    // Dialogs are portalled into <body> and removed once they have faded out.
    const dialogs = new MutationObserver(settle)
    dialogs.observe(document.body, { childList: true })
    document.addEventListener('keydown', onKeyDown, true)
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('click', settle)
    document.addEventListener('focusout', onFocusOut)
    return () => {
      clearTimeout(timer)
      dialogs.disconnect()
      document.removeEventListener('keydown', onKeyDown, true)
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('click', settle)
      document.removeEventListener('focusout', onFocusOut)
    }
  }, [scanBox])
}
