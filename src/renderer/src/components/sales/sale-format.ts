import type { SaleListStatus } from '../../../../shared/sales-history'

export const STATUS_LABELS: Record<SaleListStatus, string> = {
  completed: 'Completed',
  part_refunded: 'Part refunded',
  refunded: 'Refunded',
  voided: 'Voided'
}

export const PAYMENT_LABELS: Record<string, string> = {
  cash: 'Cash',
  card: 'Card',
  mixed: 'Cash + card'
}
