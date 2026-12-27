import { useEffect, useRef, useState } from 'react'
import { ProductEntry, type ProductEntryHandle } from '@renderer/components/pos/ProductEntry'
import { QuickItems } from '@renderer/components/pos/QuickItems'
import { ShoppingCart } from '@renderer/components/pos/ShoppingCart'
import { PaymentModal } from '@renderer/components/pos/PaymentModal'
import { ReceiptPreview } from '@renderer/components/pos/ReceiptPreview'
import { CashMovementDialog } from '@renderer/components/pos/CashMovementDialog'
import { Button } from '@renderer/components/ui/button'
import { Wallet } from 'lucide-react'
import { toast } from 'sonner'
import { ScrollArea } from '@renderer/components/ui/scroll-area'
import { usePOSStore } from '@renderer/stores/posStore'
import { useProductStore } from '@renderer/stores/productStore'
import { useKeyboardShortcuts } from '@renderer/hooks/useKeyboardShortcuts'
import { useBarcodeScanner, type TypedBeforeScan } from '@renderer/hooks/useBarcodeScanner'
import { useScanBoxFocus } from '@renderer/hooks/useScanBoxFocus'
import { useCustomerDisplay } from '@renderer/hooks/useCustomerDisplay'
import { ConfirmDialog } from '@renderer/components/ui/confirm-dialog'
import { useConfirm } from '@renderer/hooks/useConfirm'
import { openDialogCount } from '@renderer/lib/focus'
import { playErrorBeep } from '@renderer/lib/error-beep'

export function POSPage(): React.JSX.Element {
  const [paymentModalOpen, setPaymentModalOpen] = useState(false)
  const [receiptPreviewOpen, setReceiptPreviewOpen] = useState(false)
  const [completedSale, setCompletedSale] = useState<{
    saleId: string
    receiptNumber: string
  } | null>(null)
  const [searchModalOpen, setSearchModalOpen] = useState(false)
  const [quickItemsRefreshKey, setQuickItemsRefreshKey] = useState(0)
  const [clearConfirmOpen, setClearConfirmOpen] = useState(false)
  const { confirm, confirmProps } = useConfirm()
  const [cashMovementOpen, setCashMovementOpen] = useState(false)
  const productEntry = useRef<ProductEntryHandle>(null)
  const scanBox = useRef<HTMLInputElement>(null)

  // Until something has sold, the quick items are simply the first names A to Z.
  const hasBestSellers = useProductStore((s) => s.quickItems.some((p) => (p.sales_7d ?? 0) > 0))

  // Sync cart state to customer display window
  useCustomerDisplay()

  const items = usePOSStore((state) => state.items)
  const holdCurrentSale = usePOSStore((state) => state.holdCurrentSale)
  const holdWouldOverwrite = usePOSStore((state) => state.holdWouldOverwrite)
  const recallHeldSale = usePOSStore((state) => state.recallHeldSale)
  const heldSale = usePOSStore((state) => state.heldSale)
  const lastRejection = usePOSStore((state) => state.lastRejection)
  const clearRejection = usePOSStore((state) => state.clearRejection)

  const handlePaymentComplete = (saleId: string, receiptNumber: string): void => {
    setCompletedSale({ saleId, receiptNumber })
    setPaymentModalOpen(false)
    setReceiptPreviewOpen(true)
    setQuickItemsRefreshKey((k) => k + 1)
  }

  const handleReceiptClose = (): void => {
    setReceiptPreviewOpen(false)
    setCompletedSale(null)
  }

  const handlePayment = (): void => {
    if (items.length > 0) {
      setPaymentModalOpen(true)
    }
  }

  /**
   * M5: a rejected scan was a silent no-op, so the cashier rescanned or assumed
   * the item went in. The message clears itself — it is a transient notice, not a
   * state the cashier has to dismiss mid-queue.
   */
  useEffect(() => {
    if (!lastRejection) return
    toast.warning(lastRejection, { duration: 4000 })
    clearRejection()
  }, [lastRejection, clearRejection])

  /**
   * M1: one hold slot, overwritten unconditionally — holding a second sale
   * destroyed the first with no warning, while Recall did confirm.
   */
  const handleHold = async (): Promise<void> => {
    if (items.length === 0) return
    if (holdWouldOverwrite()) {
      const ok = await confirm({
        title: 'Replace the sale already on hold?',
        description:
          'There is only one hold slot. The basket currently held will be discarded and cannot be recovered.',
        confirmLabel: 'Replace it',
        destructive: true
      })
      if (!ok) return
    }
    holdCurrentSale()
  }

  /** F5. Asks what the Recall button in the cart asks, in the same words. */
  const handleRecall = async (): Promise<void> => {
    if (heldSale === null) return
    if (items.length > 0) {
      const ok = await confirm({
        title: 'Replace Current Cart?',
        description:
          'Recalling the held sale will discard the items currently in your cart. Continue?',
        confirmLabel: 'Recall Sale'
      })
      if (!ok) return
    }
    recallHeldSale()
  }

  /**
   * A barcode scanned anywhere on the till. An open receipt belongs to a finished
   * sale, so the scan is the next customer's first item. Any other window is a
   * question or an amount half entered: the scan must not touch it, nor change
   * the cart behind it.
   */
  const handleScan = (code: string, typed: TypedBeforeScan | null): void => {
    const dialogs = openDialogCount()
    if (dialogs === 1 && searchModalOpen) {
      productEntry.current?.searchList(code, typed)
      return
    }
    if (dialogs > 1 || (dialogs === 1 && !receiptPreviewOpen)) {
      if (typed) void productEntry.current?.undoIfOneScan(code, typed)
      toast.warning('Scan ignored. Finish or close this window first.', { id: 'scan-ignored' })
      playErrorBeep()
      return
    }
    if (receiptPreviewOpen) handleReceiptClose()
    productEntry.current?.scan(code, typed)
  }
  useBarcodeScanner(handleScan, scanBox)
  useScanBoxFocus(scanBox)

  /**
   * A tap on Hold or Pay takes the focus out of the quantity box, which saves the
   * number typed there. A function key does not, so do it here.
   */
  const saveTypedQuantity = (): void => {
    const active = document.activeElement
    if (active instanceof HTMLInputElement && active !== scanBox.current) active.blur()
  }

  // Keyboard shortcuts
  useKeyboardShortcuts({
    onF2: () => setSearchModalOpen(true),
    onF4: () => {
      saveTypedQuantity()
      void handleHold()
    },
    onF5: () => void handleRecall(),
    // F8 goes through the same confirmation dialog as the Clear button
    onF8: () => items.length > 0 && setClearConfirmOpen(true),
    onF9: () => {
      saveTypedQuantity()
      handlePayment()
    },
    onEscape: () => {
      if (searchModalOpen) setSearchModalOpen(false)
      // Not the payment dialog: it closes itself on Escape, and only it knows
      // whether a sale is being saved.
      if (receiptPreviewOpen) handleReceiptClose()
    }
  })

  return (
    <div className="flex h-full gap-4 bg-canvas p-4">
      {/* Left — find products */}
      <section className="flex w-[44%] min-w-0 flex-col gap-4">
        <div className="space-y-3 rounded-2xl border bg-card p-4 shadow-xs">
          <div className="flex items-center justify-between gap-3">
            <h2 className="text-lg font-semibold">Find product</h2>
            <Button variant="outline" onClick={() => setCashMovementOpen(true)}>
              <Wallet />
              Cash In / Out
            </Button>
          </div>
          <ProductEntry
            ref={productEntry}
            inputRef={scanBox}
            searchOpen={searchModalOpen}
            onSearchOpenChange={setSearchModalOpen}
          />
        </div>

        <div className="flex min-h-0 flex-1 flex-col rounded-2xl border bg-card shadow-xs">
          <div className="flex items-center justify-between border-b px-4 py-3">
            <h2 className="text-lg font-semibold">Quick items</h2>
            {hasBestSellers && <span className="text-sm text-muted-foreground">Best sellers</span>}
          </div>
          <ScrollArea className="min-h-0 flex-1">
            <div className="p-4">
              <QuickItems refreshTrigger={quickItemsRefreshKey} />
            </div>
          </ScrollArea>
        </div>
      </section>

      {/* Right — the cart */}
      <section className="flex min-w-0 flex-1 flex-col">
        <ShoppingCart
          onPayment={() => setPaymentModalOpen(true)}
          onHold={() => void handleHold()}
          clearConfirmOpen={clearConfirmOpen}
          onClearConfirmOpenChange={setClearConfirmOpen}
        />
      </section>

      {/* Payment Modal */}
      <PaymentModal
        open={paymentModalOpen}
        onClose={() => setPaymentModalOpen(false)}
        onComplete={handlePaymentComplete}
      />

      <CashMovementDialog open={cashMovementOpen} onClose={() => setCashMovementOpen(false)} />

      {/* Receipt Preview */}
      {completedSale && (
        <ReceiptPreview
          open={receiptPreviewOpen}
          onClose={handleReceiptClose}
          saleId={completedSale.saleId}
          receiptNumber={completedSale.receiptNumber}
        />
      )}

      <ConfirmDialog {...confirmProps} />
    </div>
  )
}
