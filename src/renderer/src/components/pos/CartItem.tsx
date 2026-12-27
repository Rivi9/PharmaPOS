import { Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@renderer/components/ui/button'
import { Badge } from '@renderer/components/ui/badge'
import { QuantityStepper } from '@renderer/components/common/number-input'
import type { CartItem as CartItemType } from '@renderer/lib/types'
import { formatCurrency } from '@renderer/lib/calculations'
import { useSettingsStore } from '@renderer/stores/settingsStore'
import { daysUntil } from '../../../../shared/dates'

/**
 * L9: `new Date('2026-03-15')` parses as UTC midnight, which compared against
 * local midnight made every countdown a day optimistic — so "expires today"
 * never appeared, on the one day it matters most. `daysUntil` compares local
 * calendar dates.
 */
function getDaysUntilExpiry(expiryDate: string): number {
  return daysUntil(expiryDate) ?? 0
}

interface CartItemProps {
  item: CartItemType
  index: number
  onUpdateQuantity: (index: number, quantity: number) => void
  onRemove: (index: number) => void
}

export function CartItem({
  item,
  index,
  onUpdateQuantity,
  onRemove
}: CartItemProps): React.JSX.Element {
  const currencySymbol = useSettingsStore((s) => s.settings.currency_symbol)
  const maxStock =
    item.product.total_stock != null ? Math.max(0, Math.floor(item.product.total_stock)) : undefined
  const days = item.product.nearest_expiry ? getDaysUntilExpiry(item.product.nearest_expiry) : null

  // A narrow cart (1024 wide) gives the name a row of its own, with the price and
  // the controls under it; a wide one puts the controls beside it. The name wraps
  // and is never cut off: the strength is at its end.
  return (
    <div
      data-testid="cart-line"
      className="grid grid-cols-[minmax(0,1fr)_auto_7rem_auto] items-center gap-x-2 border-b py-1 last:border-b-0 @xl:gap-x-3 @xl:py-1.5"
    >
      <div className="col-span-4 flex flex-wrap items-center gap-x-2 @xl:col-span-1 @xl:self-end">
        <p className="min-w-0 text-base leading-5 font-semibold break-words">{item.product.name}</p>
        {days !== null && days < 0 && (
          <Badge
            variant="outline"
            className="border-destructive/30 bg-destructive/10 text-destructive"
          >
            Expired
          </Badge>
        )}
        {days !== null && days >= 0 && days <= 30 && (
          <Badge variant="outline" className="border-warning/30 bg-warning-muted text-warning">
            {days === 0 ? 'Expires today' : `Expires in ${days}d`}
          </Badge>
        )}
      </div>

      <p className="text-sm leading-5 text-muted-foreground tabular-nums @xl:col-start-1 @xl:row-start-2 @xl:self-start">
        {formatCurrency(item.unit_price, currencySymbol)} each
        {item.product.generic_name && (
          <span className="hidden @xl:inline"> · {item.product.generic_name}</span>
        )}
      </p>

      {/* The store clamps to available stock; the toast says why the number stopped. */}
      <QuantityStepper
        value={item.quantity}
        max={maxStock}
        onChange={(qty) => onUpdateQuantity(index, qty)}
        onExceedMax={() =>
          toast.warning(`Only ${maxStock} ${item.product.name} in stock`, {
            id: `limit-${item.product.id}`
          })
        }
        aria-label={`Quantity of ${item.product.name}`}
        className="@xl:col-start-2 @xl:row-span-2 @xl:row-start-1"
      />

      {/* Line total */}
      <p
        data-testid="line-total"
        className="text-right text-lg font-semibold break-words tabular-nums @xl:col-start-3 @xl:row-span-2 @xl:row-start-1"
      >
        {formatCurrency(item.line_total, currencySymbol)}
      </p>

      <Button
        size="icon"
        variant="ghost"
        className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive active:bg-destructive/20 @xl:col-start-4 @xl:row-span-2 @xl:row-start-1"
        onClick={() => onRemove(index)}
        aria-label={`Remove ${item.product.name}`}
      >
        <Trash2 />
      </Button>
    </div>
  )
}
