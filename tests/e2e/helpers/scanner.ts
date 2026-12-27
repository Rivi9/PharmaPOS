import type { Page } from '@playwright/test'

/**
 * Scan a barcode the way a USB scanner does: as very fast key presses that go to
 * whatever has focus, ending in Enter.
 *
 * Do not click or fill the scan box first. That hides the bug this exists to
 * catch — focus left on a button, a quantity box or the page body after a sale.
 */
export async function scanBarcode(
  page: Page,
  code: string,
  { delay = 3 }: { delay?: number } = {}
): Promise<void> {
  await page.keyboard.type(code, { delay })
  await page.keyboard.press('Enter')
}
