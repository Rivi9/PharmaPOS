import type { BrowserWindow } from 'electron'
import { logError, logWarning } from './services/logging/logger'

/** A page that keeps dying is not reloaded more often than this. */
const MAX_RELOADS = 3
const RELOAD_WINDOW_MS = 60_000
/** How long the page has to show a sign of life after a close request. */
const REPLY_TIMEOUT_MS = 5_000

export interface RendererGuard {
  /** The page is gone or frozen, so it can never confirm a close. */
  isUnreachable: () => boolean
  /** Check that the page still runs; the answer shows in `isUnreachable` later. */
  probe: () => void
}

/**
 * Recover from a crashed page, and know when the page cannot answer.
 *
 * Closing the window waits for the page to confirm, so that Alt+F4 cannot skip
 * End Shift. A page that had crashed never confirmed, and the only way out was
 * Task Manager.
 */
export function guardRenderer(window: BrowserWindow): RendererGuard {
  let gone = false
  let frozen = false
  let reloads: number[] = []
  const contents = window.webContents

  contents.on('render-process-gone', (_event, details) => {
    gone = true
    logError('The window crashed', undefined, {
      reason: details.reason,
      exitCode: details.exitCode
    })
    if (details.reason === 'clean-exit') return

    const now = Date.now()
    reloads = reloads.filter((time) => now - time < RELOAD_WINDOW_MS)
    if (reloads.length >= MAX_RELOADS) {
      logError('The window keeps crashing — not reloading it again')
      return
    }
    reloads.push(now)
    // Not from inside the event: Electron is still tearing the old page down.
    setImmediate(() => {
      if (!window.isDestroyed()) contents.reload()
    })
  })
  contents.on('did-finish-load', () => {
    gone = false
    frozen = false
  })

  window.on('unresponsive', () => {
    frozen = true
    logWarning('The window stopped responding')
  })
  window.on('responsive', () => {
    frozen = false
  })

  return {
    isUnreachable: () => gone || frozen || contents.isCrashed(),
    probe: () => {
      // Only marks the page as frozen, so a slow page is not closed under the
      // cashier's hands: it takes a second press on the close button.
      const timer = setTimeout(() => {
        frozen = true
        logWarning('The window did not answer a close request')
      }, REPLY_TIMEOUT_MS)
      contents
        .executeJavaScript('0')
        .then(() => {
          frozen = false
        })
        .catch(() => {})
        .finally(() => clearTimeout(timer))
    }
  }
}
