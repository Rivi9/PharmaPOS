/** Input types that hold text, i.e. where a key press leaves a character. */
const TEXT_INPUT_TYPES = new Set(['text', 'search', 'tel', 'number', 'password', 'email', 'url'])

export type TextField = HTMLInputElement | HTMLTextAreaElement

export function isTextField(el: Element | null): el is TextField {
  if (el instanceof HTMLTextAreaElement) return true
  return el instanceof HTMLInputElement && TEXT_INPUT_TYPES.has(el.type)
}

const OPEN_DIALOGS = ['dialog', 'alert-dialog', 'sheet']
  .map((name) => `[data-slot="${name}-content"][data-state="open"]`)
  .join(',')

/**
 * How many dialogs are open right now, whoever opened them: the till cannot see
 * the state of End Shift or of the cart's own confirmations. Read from the DOM,
 * so a dialog that is only fading out no longer counts. Popovers (the search
 * suggestions) are not dialogs.
 */
export function openDialogCount(): number {
  return document.querySelectorAll(OPEN_DIALOGS).length
}
