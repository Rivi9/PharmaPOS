import { useState, useEffect, useRef, useCallback } from 'react'
import { toast } from 'sonner'
import {
  CreditCard,
  Banknote,
  CircleAlert,
  CircleCheck,
  UserCheck,
  UserPlus,
  UserX
} from 'lucide-react'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle
} from '@renderer/components/ui/dialog'
import { Input } from '@renderer/components/ui/input'
import { Button } from '@renderer/components/ui/button'
import { Field, FieldLabel } from '@renderer/components/ui/field'
import { Alert, AlertDescription } from '@renderer/components/ui/alert'
import {
  Item,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle
} from '@renderer/components/ui/item'
import { Spinner } from '@renderer/components/ui/spinner'
import { CashNumpad } from '@renderer/components/ui/cash-numpad'
import { NumberInput } from '@renderer/components/common/number-input'
import { cn } from '@renderer/lib/utils'
import { ipcErrorMessage } from '@renderer/lib/ipc-error'
import { usePOSStore } from '@renderer/stores/posStore'
import { useShiftStore } from '@renderer/stores/shiftStore'
import { useSettingsStore } from '@renderer/stores/settingsStore'
import { calculateChange, formatCurrency } from '@renderer/lib/calculations'
import { usePermission } from '@renderer/hooks/usePermission'
import { formatDisplayDate } from '../../../../shared/dates'
import { isAtLeast } from '../../../../shared/money'
import { isTenderTooHigh } from '../../../../shared/sale-totals'
import {
  normalisePhone,
  isValidCustomerPhone,
  hasRealCustomerName,
  planCheckoutCustomer,
  type CheckoutCustomerPlan
} from '../../../../shared/customers'

interface PaymentModalProps {
  open: boolean
  onClose: () => void
  onComplete: (saleId: string, receiptNumber: string) => void
}

type PaymentMethod = 'cash' | 'card' | 'mixed'

interface CheckoutLookup {
  /** The normalised number this answer is for. */
  phone: string
  active: { id: string; name: string; phone: string | null } | null
  heldByRemoved: boolean
}

interface PurchaseHistoryEntry {
  id: string
  receiptNumber: string
  total: number
  paymentMethod: string
  createdAt: string
  items: { productName: string; quantity: number; lineTotal: number }[]
}

/**
 * Quick-tender amounts for this total: the next round 100, 500, 1,000 and 5,000
 * above it, plus the 5,000 after that, deduplicated, first three. These used to
 * be fixed denominations (100 … 5,000), so a Rs. 1,520 sale offered "100" and
 * "500" — buttons that could only ever produce an "Insufficient cash" error.
 */
function quickTenderAmounts(total: number): number[] {
  if (!(total > 0)) return []
  const roundUp = (step: number): number => Math.ceil(total / step) * step
  const candidates = [
    roundUp(100),
    roundUp(500),
    roundUp(1000),
    roundUp(5000),
    roundUp(5000) + 5000
  ]
  return [...new Set(candidates)].filter((a) => a > total + 0.005).slice(0, 3)
}

/**
 * Open the drawer for a cash sale that is already committed. The channel reports
 * a fault as `{ success: false }` rather than rejecting, so a dead printer used
 * to leave the cashier waiting at a locked drawer with nothing on screen.
 */
async function openCashDrawer(): Promise<void> {
  let reason: string
  try {
    const result = await window.electron.printer.openDrawer()
    // No printer was ever set up here, so there is no drawer on it to open.
    if (result?.success !== false || result.notConfigured) return
    reason = ipcErrorMessage(result.error, 'The printer did not respond')
  } catch (err) {
    reason = ipcErrorMessage(err, 'The printer did not respond')
  }
  toast.error('The cash drawer did not open', {
    id: 'cash-drawer',
    description: `The sale is saved. Open the drawer with its key. ${reason}`,
    duration: 6000
  })
}

export function PaymentModal({ open, onClose, onComplete }: PaymentModalProps): React.JSX.Element {
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>('cash')
  const [cashReceived, setCashReceived] = useState('')
  const [cardAmount, setCardAmount] = useState('')
  const [customerName, setCustomerName] = useState('')
  const [customerPhone, setCustomerPhone] = useState('')
  const [error, setError] = useState('')
  const [processing, setProcessing] = useState(false)
  const [lookup, setLookup] = useState<CheckoutLookup | null>(null)
  const [purchaseHistory, setPurchaseHistory] = useState<PurchaseHistoryEntry[]>([])
  const inFlight = useRef(false)
  /** The name a phone lookup put in the box, until it is edited or cleared. */
  const autoFilledName = useRef<string | null>(null)

  const items = usePOSStore((state) => state.items)
  const saleDiscount = usePOSStore((state) => state.saleDiscount)
  const subtotal = usePOSStore((state) => state.subtotal())
  const discountAmount = usePOSStore((state) => state.discountAmount())
  const taxAmount = usePOSStore((state) => state.taxAmount())
  const total = usePOSStore((state) => state.total())
  const clearCart = usePOSStore((state) => state.clearCart)
  const currentShift = useShiftStore((state) => state.currentShift)
  const addToTodaySales = useShiftStore((state) => state.addToTodaySales)
  const refreshTodaySales = useShiftStore((state) => state.refreshTodaySales)
  const currencySymbol = useSettingsStore((state) => state.settings.currency_symbol)
  const cardEnabled = useSettingsStore((state) => state.settings.card_payment_enabled !== '0')
  const canCreateCustomer = usePermission('customers:create')

  const resetForm = useCallback((): void => {
    setPaymentMethod('cash')
    setCashReceived('')
    setCardAmount('')
    setCustomerName('')
    setCustomerPhone('')
    setLookup(null)
    setPurchaseHistory([])
    setError('')
    autoFilledName.current = null
  }, [])

  // Every sale starts from a blank dialog. It stays mounted while closed, so the
  // last customer's phone, name and history, the cash keyed in and the payment
  // method were all still there after Cancel, and a card sale left the next one
  // on Card.
  useEffect(() => {
    if (open) resetForm()
  }, [open, resetForm])

  // If card payment is turned off while a card sale is part-entered, fall back to cash
  // so the dialog can never submit a method the pharmacy does not accept.
  useEffect(() => {
    if (!cardEnabled && paymentMethod !== 'cash') {
      setPaymentMethod('cash')
      setCardAmount('')
    }
  }, [cardEnabled, paymentMethod])

  // Look the typed number up once it is a complete one. The result is tagged
  // with the number it answers, so a slow reply for an earlier keystroke is
  // never shown against what is in the box now.
  const normalisedPhone = normalisePhone(customerPhone)
  const phoneComplete = isValidCustomerPhone(normalisedPhone)
  useEffect(() => {
    // The number changed, so a name that was filled in from the old one belongs
    // to someone else. A name the cashier typed is left alone.
    const filled = autoFilledName.current
    if (filled !== null) {
      autoFilledName.current = null
      setCustomerName((name) => (name === filled ? '' : name))
    }

    if (!phoneComplete || !normalisedPhone) {
      setLookup(null)
      setPurchaseHistory([])
      return
    }

    let cancelled = false
    const timer = setTimeout(async () => {
      try {
        const result = await window.electron.customers.checkoutLookup(normalisedPhone)
        if (cancelled) return
        const active: CheckoutLookup['active'] = result?.active ?? null
        setLookup({ phone: normalisedPhone, active, heldByRemoved: !!result?.heldByRemoved })
        // A real name on file fills the box; a placeholder ("Customer 4567")
        // does not, so whatever the cashier types is what gets saved.
        if (active && hasRealCustomerName(active.name, active.phone)) {
          setCustomerName(active.name)
          autoFilledName.current = active.name
        }
        const history = active ? await window.electron.customers.purchaseHistory(active.id) : []
        if (!cancelled) setPurchaseHistory(history ?? [])
      } catch {
        if (cancelled) return
        setLookup(null)
        setPurchaseHistory([])
      }
    }, 400)

    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [normalisedPhone, phoneComplete])

  // The same decision createSale makes with the same inputs, so what the card
  // says is what Complete Sale does. `null` while a lookup is outstanding.
  const customerPlan: CheckoutCustomerPlan | null = !normalisedPhone
    ? null
    : !phoneComplete
      ? { kind: 'none', reason: 'invalid-phone' }
      : lookup?.phone === normalisedPhone
        ? planCheckoutCustomer({
            phone: normalisedPhone,
            typedName: customerName,
            active: lookup.active,
            heldByRemoved: lookup.heldByRemoved,
            canCreate: canCreateCustomer
          })
        : null

  const cashReceivedNum = parseFloat(cashReceived) || 0
  const cardAmountNum = parseFloat(cardAmount) || 0
  const change = paymentMethod === 'cash' ? calculateChange(cashReceivedNum, total) : 0
  // A barcode scanned into the cash field, or a few zeros too many.
  const tenderTooHigh = paymentMethod === 'cash' && isTenderTooHigh(cashReceivedNum, total)

  const handlePaymentMethodChange = (method: PaymentMethod): void => {
    setPaymentMethod(method)
    setError('')
    setCashReceived('')
    if (method === 'card') {
      setCardAmount(total.toFixed(2))
    } else {
      setCardAmount('')
    }
  }

  const updateCash = (value: string): void => {
    setCashReceived(value)
    setError('')
    if (paymentMethod === 'mixed') {
      const cash = parseFloat(value) || 0
      const remaining = Math.max(0, total - cash)
      setCardAmount(remaining.toFixed(2))
    }
  }

  const validatePayment = (): boolean => {
    if (paymentMethod === 'cash') {
      // Half-cent tolerance so an exact tender is never rejected by float drift —
      // this used to fail with "Insufficient cash. Need Rs. 0.00 more."
      if (!isAtLeast(cashReceivedNum, total)) {
        setError(
          `Insufficient cash. Need ${formatCurrency(total - cashReceivedNum, currencySymbol)} more.`
        )
        return false
      }
      if (tenderTooHigh) {
        setError(
          `${formatCurrency(cashReceivedNum, currencySymbol)} is far more than the total. ` +
            'Clear it and enter the cash the customer gave you.'
        )
        return false
      }
    } else if (paymentMethod === 'mixed') {
      const totalPaid = cashReceivedNum + cardAmountNum
      if (Math.abs(totalPaid - total) > 0.01) {
        setError(
          `Payment mismatch. Total: ${formatCurrency(total, currencySymbol)}, Paid: ${formatCurrency(totalPaid, currencySymbol)}`
        )
        return false
      }
    }
    return true
  }

  const handleComplete = async (): Promise<void> => {
    // In-flight latch. `processing` only disables the button, and the numpad's
    // global Enter handler bypasses the button entirely — so key-repeat or a
    // double tap re-entered here during the stock-recheck await and committed
    // the sale twice: two receipts, stock deducted twice, drawer double-counted.
    if (inFlight.current) return
    if (!validatePayment()) return
    if (!currentShift) {
      setError('No active shift found')
      return
    }

    inFlight.current = true
    setProcessing(true)
    setError('')

    try {
      // H7: Pre-payment stock recheck — verify every cart item still has enough
      // stock before committing the sale. Catches concurrent inventory adjustments.
      // M15: this used to search by NAME against a LIMIT 20 result set and look
      // for the id in it, so a product whose name sorts late among its matches —
      // "Zinc", behind a dozen "… + Zinc" combinations — simply was not in the
      // page, `fresh` was undefined, and a perfectly stocked item was reported
      // out of stock, blocking the sale with no way for the cashier to proceed.
      // Look it up by id.
      const outOfStockNames: string[] = []
      for (const item of items) {
        const stock = await window.electron.checkStockAvailability(item.product.id)
        if ((stock?.available ?? 0) < item.quantity) {
          outOfStockNames.push(item.product.name)
        }
      }
      if (outOfStockNames.length > 0) {
        setError(`Insufficient stock: ${outOfStockNames.join(', ')}. Please adjust quantities.`)
        setProcessing(false)
        return
      }

      // shift_id and user_id are deliberately not sent: the main process resolves
      // both from the authenticated session, so a sale cannot be booked against
      // someone else or against a shift that has already been counted and closed.
      const saleData = {
        items: items.map((item) => ({
          product_id: item.product.id,
          product_name: item.product.name,
          quantity: item.quantity,
          unit_price: item.unit_price,
          line_total: item.line_total
        })),
        subtotal,
        discount_amount: discountAmount,
        discount_type: saleDiscount?.type || null,
        discount_value: saleDiscount?.value || 0,
        tax_amount: taxAmount,
        total,
        payment_method: paymentMethod,
        cash_received:
          paymentMethod === 'cash'
            ? cashReceivedNum
            : paymentMethod === 'mixed'
              ? cashReceivedNum
              : 0,
        card_received:
          paymentMethod === 'card' ? total : paymentMethod === 'mixed' ? cardAmountNum : 0,
        change_given: change,
        customer_name: customerName.trim() || undefined,
        customer_phone: customerPhone.trim() || undefined
      }

      const result = await window.electron.createSale(saleData)

      // C2: Only proceed if the sale was actually committed
      if (!result?.sale_id) {
        setError(result?.error || 'Failed to complete sale. Please try again.')
        return
      }

      addToTodaySales(total)
      // Then reconcile against the database, so the header cannot drift from what
      // the shift actually took (L4).
      void refreshTodaySales(currentShift.id)

      // Drawer is kicked independently of printing. It used to ride inside the
      // receipt byte stream, so a cashier who pressed Close instead of Print — or
      // hit any printer fault — got a committed cash sale with a locked till.
      // Not awaited: the receipt must not wait on a printer that is timing out.
      if (paymentMethod !== 'card') void openCashDrawer()

      window.electron.display
        .saleComplete({
          total,
          cash_received:
            paymentMethod === 'cash' || paymentMethod === 'mixed' ? cashReceivedNum : 0,
          change_given: change,
          currency: currencySymbol
        })
        .catch(() => {})

      // With the cart, or the closing dialog shows the whole tender as change.
      clearCart()
      resetForm()

      onComplete(result.sale_id, result.receipt_number)
    } catch (err) {
      setError(ipcErrorMessage(err, 'Failed to complete sale'))
    } finally {
      setProcessing(false)
      // Release the latch on EVERY exit, not just the happy path. It was only
      // ever set, so an out-of-stock refusal or any thrown error left it true and
      // the Complete Sale button dead for the rest of the modal's life — the till
      // looked frozen with a full basket on screen.
      inFlight.current = false
    }
  }

  const showCashEntry = paymentMethod === 'cash' || paymentMethod === 'mixed'
  const quickAmounts = quickTenderAmounts(total)
  // Same half-cent tolerance as validatePayment, so the panel never shows
  // "Short Rs. 0.00" for a tender that Complete Sale would accept.
  const cashCovers = isAtLeast(cashReceivedNum, total)
  const itemCount = items.reduce((n, item) => n + item.quantity, 0)

  return (
    <Dialog open={open} onOpenChange={onClose}>
      {/* A mis-tap on the overlay used to discard a keyed-in payment silently —
          payment is dismissed only via the explicit Cancel button. */}
      <DialogContent
        className="flex max-h-[calc(100dvh-2rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-4xl"
        onInteractOutside={(e) => e.preventDefault()}
      >
        <DialogHeader className="shrink-0 flex-row items-end justify-between gap-4 border-b px-6 pt-5 pb-4 pr-16">
          <div className="space-y-1">
            <DialogTitle className="text-2xl font-semibold">Complete Sale</DialogTitle>
            <DialogDescription className="text-base">
              {itemCount} {itemCount === 1 ? 'item' : 'items'}
              {discountAmount > 0 && ` · ${formatCurrency(discountAmount, currencySymbol)} off`}
            </DialogDescription>
          </div>
          <div className="text-right">
            <p className="text-sm font-medium text-muted-foreground">Total due</p>
            <p className="text-4xl font-bold tracking-tight tabular-nums text-primary">
              {formatCurrency(total, currencySymbol)}
            </p>
          </div>
        </DialogHeader>

        <div
          className={cn(
            'grid min-h-0 flex-1 gap-6 overflow-y-auto overscroll-contain p-6',
            // Two columns on the till: the customer fields sit under the numpad,
            // where they are on screen without scrolling at 700px high.
            'md:grid-cols-[minmax(0,1fr)_20rem] md:grid-rows-[auto_1fr]'
          )}
        >
          {/* Left: method, tender, change, who the customer is */}
          <div className="min-w-0 space-y-5 md:row-span-2">
            {/* Payment Method — large touch buttons. Kept first in the DOM: Radix
                focuses the first tabbable element, and it must be a button, not the
                cash field (see the scanner guard in CashNumpad). */}
            <div
              role="group"
              aria-label="Payment method"
              className={cn('grid gap-3', cardEnabled ? 'grid-cols-2' : 'grid-cols-1')}
            >
              <Button
                variant={paymentMethod === 'cash' ? 'default' : 'outline'}
                aria-pressed={paymentMethod === 'cash'}
                onClick={() => handlePaymentMethodChange('cash')}
                className="h-16 text-lg"
              >
                <Banknote className="size-6" />
                Cash
              </Button>
              {cardEnabled && (
                <Button
                  variant={paymentMethod === 'card' ? 'default' : 'outline'}
                  aria-pressed={paymentMethod === 'card'}
                  onClick={() => handlePaymentMethodChange('card')}
                  className="h-16 text-lg"
                >
                  <CreditCard className="size-6" />
                  Card
                </Button>
              )}
              {/* <Button
                variant={paymentMethod === 'mixed' ? 'default' : 'outline'}
                onClick={() => handlePaymentMethodChange('mixed')}
                className="h-16 grow flex flex-col items-center gap-1"
              >
                <Split className="h-6 w-6" />
                <span>Mixed</span>
              </Button> */}
            </div>

            {/* Cash entry section */}
            {showCashEntry && (
              <div className="space-y-3">
                <Field>
                  <FieldLabel htmlFor="cash-received" className="text-base">
                    Cash Received
                  </FieldLabel>
                  <NumberInput
                    id="cash-received"
                    decimal
                    value={cashReceived}
                    onValueChange={updateCash}
                    placeholder="0.00"
                    className="h-16 pr-4 text-right text-3xl font-bold"
                  />
                </Field>

                {/* Quick tender: exact, then the next round amounts above the total */}
                <div className="grid grid-cols-4 gap-2">
                  <Button
                    variant="secondary"
                    size="lg"
                    className="text-base font-semibold"
                    onClick={() => updateCash(total.toFixed(2))}
                  >
                    Exact
                  </Button>
                  {quickAmounts.map((amount) => (
                    <Button
                      key={amount}
                      variant="outline"
                      size="lg"
                      className="px-2 text-base font-semibold tabular-nums"
                      onClick={() => updateCash(String(amount))}
                    >
                      {amount.toLocaleString('en-US')}
                    </Button>
                  ))}
                </div>

                {/* Change display — always present so the layout never jumps */}
                {paymentMethod === 'cash' && (
                  <div
                    aria-live="polite"
                    className={cn(
                      'flex items-center justify-between gap-4 rounded-xl px-5 py-4',
                      cashReceivedNum <= 0
                        ? 'bg-muted/50 text-muted-foreground'
                        : cashCovers && !tenderTooHigh
                          ? 'bg-success-muted text-success'
                          : 'bg-destructive/10 text-destructive'
                    )}
                  >
                    <span className="text-lg font-semibold">
                      {tenderTooHigh
                        ? 'Check the cash amount'
                        : cashReceivedNum > 0 && !cashCovers
                          ? 'Short'
                          : 'Change due'}
                    </span>
                    <span className="truncate text-5xl font-bold tracking-tight tabular-nums">
                      {tenderTooHigh
                        ? '—'
                        : cashReceivedNum > 0 && !cashCovers
                          ? formatCurrency(total - cashReceivedNum, currencySymbol)
                          : formatCurrency(change, currencySymbol)}
                    </span>
                  </div>
                )}
              </div>
            )}

            {/* Mixed payment — card amount (auto-calculated) */}
            {paymentMethod === 'mixed' && (
              <Field>
                <FieldLabel htmlFor="card-amount" className="text-base">
                  Card Amount (auto)
                </FieldLabel>
                <NumberInput
                  id="card-amount"
                  decimal
                  value={cardAmount}
                  onValueChange={setCardAmount}
                  className="text-lg"
                  placeholder="0.00"
                />
              </Field>
            )}

            {/* What the customer fields will do. In this column because it has the
                room: under the fields it was off screen at 700px high. */}
            <CheckoutCustomerNotice plan={customerPlan} historyCount={purchaseHistory.length} />

            {purchaseHistory.length > 0 && (
              <div className="max-h-48 overflow-y-auto overscroll-contain rounded-xl border">
                <p className="sticky top-0 border-b bg-card px-3 py-2 text-sm font-semibold text-muted-foreground">
                  Purchase History
                </p>
                <div className="divide-y">
                  {purchaseHistory.map((sale) => (
                    <div key={sale.id} className="px-3 py-2">
                      <div className="flex justify-between text-sm">
                        <span className="text-muted-foreground">
                          {formatDisplayDate(sale.createdAt)}
                        </span>
                        <span className="font-medium tabular-nums">
                          {formatCurrency(sale.total, currencySymbol)}
                        </span>
                      </div>
                      <div className="mt-0.5 text-sm text-muted-foreground">
                        {sale.items.map((item, i) => (
                          <span key={i}>
                            {item.productName} &times; {item.quantity}
                            {i < sale.items.length - 1 ? ', ' : ''}
                          </span>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* Customer. Before the numpad in the DOM, so Tab reaches it without
              stepping through twelve number keys. */}
          <div className="min-w-0 space-y-3 border-t pt-4 md:col-start-2 md:row-start-2">
            <p className="text-base font-medium text-muted-foreground">Customer (Optional)</p>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field>
                <FieldLabel htmlFor="customer-phone">Phone</FieldLabel>
                <Input
                  id="customer-phone"
                  type="tel"
                  inputMode="tel"
                  autoComplete="off"
                  placeholder="Phone number"
                  value={customerPhone}
                  onChange={(e) => setCustomerPhone(e.target.value)}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="customer-name">Name</FieldLabel>
                <Input
                  id="customer-name"
                  autoComplete="off"
                  placeholder="Customer name"
                  value={customerName}
                  onChange={(e) => setCustomerName(e.target.value)}
                />
              </Field>
            </div>
          </div>

          {/* Right: numpad for cash, terminal prompt for card. The numpad only
              mounts for cash entry — its global Enter handler is what submits, so
              a card sale is never committed by a stray keypress. */}
          {showCashEntry ? (
            <CashNumpad
              value={cashReceived}
              onChange={updateCash}
              onSubmit={handleComplete}
              className="content-start md:col-start-2 md:row-start-1"
            />
          ) : (
            <div className="flex flex-col items-center justify-center gap-3 rounded-xl border border-dashed bg-muted/40 p-6 text-center md:col-start-2 md:row-start-1">
              <div className="flex size-14 items-center justify-center rounded-full bg-accent text-accent-foreground">
                <CreditCard className="size-7" />
              </div>
              <p className="text-lg font-semibold">
                Charge {formatCurrency(total, currencySymbol)} on the card terminal
              </p>
              <p className="text-base text-muted-foreground">
                Tap Complete Sale once the terminal shows the payment approved.
              </p>
            </div>
          )}
        </div>

        {/* Action row — outside the scroll region. "Complete Sale" used to start
            ~215px below the fold on every sale, and the only thing under the
            finger in the scroll region was the numpad: a drag inside Chromium's
            ~8px touch slop registers as a click, injecting a stray digit into the
            amount being confirmed. The error lives here too, so a refusal is
            always on screen next to the button that caused it. */}
        <div className="shrink-0 space-y-3 border-t bg-background p-4">
          {error && (
            <Alert variant="destructive" className="bg-destructive/10">
              <CircleAlert />
              <AlertDescription className="text-base font-medium text-destructive">
                {error}
              </AlertDescription>
            </Alert>
          )}
          <div className="flex gap-3">
            <Button
              variant="outline"
              size="xl"
              onClick={onClose}
              disabled={processing}
              className="flex-1 font-medium"
            >
              Cancel
            </Button>
            <Button
              size="xl"
              onClick={handleComplete}
              disabled={processing}
              className="flex-[2] font-bold"
            >
              {processing ? <Spinner className="size-6" /> : <CircleCheck />}
              {processing ? 'Processing...' : 'Complete Sale'}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}

/**
 * Tells the cashier what Complete Sale will do with the customer fields:
 * attach to someone on file, save someone new, or neither (and why).
 */
function CheckoutCustomerNotice({
  plan,
  historyCount
}: {
  plan: CheckoutCustomerPlan | null
  historyCount: number
}): React.JSX.Element | null {
  if (!plan || (plan.kind === 'none' && plan.reason === 'no-phone')) return null

  if (plan.kind === 'link') {
    return (
      <Item variant="muted" size="sm" className="bg-success-muted" data-testid="customer-notice">
        <ItemMedia variant="icon" className="text-success">
          <UserCheck className="size-5" />
        </ItemMedia>
        <ItemContent>
          <ItemTitle className="text-base">{plan.displayName}</ItemTitle>
          <ItemDescription>
            Returning customer
            {historyCount > 0 &&
              ` · ${historyCount} recent ${historyCount === 1 ? 'purchase' : 'purchases'}`}
            {plan.fillName && ' · name will be saved'}
          </ItemDescription>
        </ItemContent>
      </Item>
    )
  }

  if (plan.kind === 'create') {
    return (
      <Item variant="muted" size="sm" className="bg-info-muted" data-testid="customer-notice">
        <ItemMedia variant="icon" className="text-info">
          <UserPlus className="size-5" />
        </ItemMedia>
        <ItemContent>
          <ItemTitle className="text-base">New customer — will be saved</ItemTitle>
          <ItemDescription>
            {plan.placeholder
              ? `Saved as “${plan.name}” until a name is given`
              : `Saved as ${plan.name}`}
          </ItemDescription>
        </ItemContent>
      </Item>
    )
  }

  const reason = {
    'invalid-phone': 'Enter a 10-digit number to save this customer',
    removed: 'This number belongs to a removed customer — the sale won’t be added to their history',
    'not-permitted': 'Not saved — your role can’t add customers'
  }[plan.reason]

  return (
    <Item variant="muted" size="sm" data-testid="customer-notice">
      <ItemMedia variant="icon" className="text-muted-foreground">
        <UserX className="size-5" />
      </ItemMedia>
      <ItemContent>
        <ItemDescription className="text-base">{reason}</ItemDescription>
      </ItemContent>
    </Item>
  )
}
