import { useState, useRef, useEffect, useImperativeHandle } from 'react'
import { toast } from 'sonner'
import { ListIcon } from 'lucide-react'
import { InputGroupButton } from '@renderer/components/ui/input-group'
import { SearchCombobox } from '@renderer/components/common/search-combobox'
import { ProductOption } from '@renderer/components/common/product-option'
import type { TypedBeforeScan } from '@renderer/hooks/useBarcodeScanner'
import { playErrorBeep } from '@renderer/lib/error-beep'
import { usePOSStore } from '@renderer/stores/posStore'
import { SearchModal } from './SearchModal'
import type { Product } from '@renderer/lib/types'
import { daysUntil, formatDisplayDate } from '../../../../shared/dates'

/** What the till does with a barcode scanned anywhere on the screen. */
export interface ProductEntryHandle {
  /**
   * Look the code up and add the product, as Enter in the box does. `typed` is what
   * was typed just before the scan: the start of its code, if a pause split it.
   */
  scan: (code: string, typed: TypedBeforeScan | null) => void
  /**
   * For a scan that is ignored: take `typed` back out of its field if it was the
   * start of the code, and leave it if a person typed it.
   */
  undoIfOneScan: (code: string, typed: TypedBeforeScan) => Promise<boolean>
  /** Search the open Browse list for the code. */
  searchList: (code: string, typed: TypedBeforeScan | null) => void
}

interface ProductEntryProps {
  ref?: React.Ref<ProductEntryHandle>
  /** The scan box, for the till to put the focus back into. */
  inputRef: React.RefObject<HTMLInputElement | null>
  searchOpen: boolean
  onSearchOpenChange: (open: boolean) => void
}

const SUGGESTION_LIMIT = 8

/** Expiry notice for a product that was just added; local calendar days (L9). */
function warnIfExpiring(product: Product): void {
  if (!product.nearest_expiry) return
  const days = daysUntil(product.nearest_expiry)
  if (days === null || days > 30) return
  const description = `Expiry ${formatDisplayDate(product.nearest_expiry)}`
  if (days < 0) {
    toast.error(`${product.name} is EXPIRED`, { description })
    return
  }
  // Stock may still be sold on its expiry date.
  const when = days === 0 ? 'today' : `in ${days} day${days === 1 ? '' : 's'}`
  toast.warning(`${product.name} expires ${when}`, { description })
}

/** Scanners add or drop leading zeros: one barcode reads as UPC-A or as EAN-13. */
const bareCode = (code: string | null | undefined): string => (code ?? '').replace(/^0+/, '')

export function ProductEntry({
  ref,
  inputRef,
  searchOpen,
  onSearchOpenChange
}: ProductEntryProps): React.JSX.Element {
  const [query, setQuery] = useState('')
  const [listSearch, setListSearch] = useState({ query: '' })
  const addItem = usePOSStore((state) => state.addItem)

  // Auto-focus on mount; useScanBoxFocus keeps it there afterwards.
  useEffect(() => {
    inputRef.current?.focus()
  }, [inputRef])

  const openList = (text: string): void => {
    setListSearch({ query: text })
    onSearchOpenChange(true)
  }

  const closeList = (): void => {
    onSearchOpenChange(false)
    // F2 opens the list on whatever this holds; not on the last scanned code.
    setListSearch({ query: '' })
    inputRef.current?.focus()
  }

  /**
   * Every path into the cart goes through here: tap, scan, or the full search.
   * False when the product did not go in.
   */
  const addToCart = (product: Product): boolean => {
    if (!product.total_stock || product.total_stock <= 0) {
      toast.error(`${product.name} has no stock`)
      return false
    }
    warnIfExpiring(product)
    addItem(product, 1)
    // The store refuses when the cart already holds all of it; POSPage says why.
    return usePOSStore.getState().lastRejection === null
  }

  const chooseProduct = (product: Product): void => {
    setQuery('')
    addToCart(product)
    inputRef.current?.focus()
  }

  /**
   * The product with exactly this code. A scan is never anything else: the search
   * also matches part of a barcode, SKU or name, so a code missing from the
   * catalogue, or read half, used to put whichever medicine contained it into the
   * cart.
   */
  const findExact = async (code: string): Promise<Product | null> => {
    const product = await window.electron.getProductByBarcode(code)
    if (product) return product
    const found: (Product & { search_rank?: number })[] = await window.electron.searchProducts(
      bareCode(code) || code,
      SUGGESTION_LIMIT
    )
    return found.find((p) => p.search_rank === 0 || bareCode(p.barcode) === bareCode(code)) ?? null
  }

  /**
   * Enter without choosing a row: a scanner, or a typed code. Exact barcode is
   * the fast path; otherwise the ranked search decides — one hit (or an exact
   * SKU/barcode at rank 0) goes straight in, several open the full search list.
   */
  const lookUp = async (typed: string, scanned: boolean): Promise<void> => {
    // The cashier may be typing the next name already; only clear this text.
    const clearTyped = (): void => setQuery((q) => (q.trim() === typed ? '' : q))
    try {
      const exact = scanned
        ? await findExact(typed)
        : await window.electron.getProductByBarcode(typed)
      if (exact) {
        clearTyped()
        if (!addToCart(exact)) playErrorBeep()
        return
      }
      const matches: (Product & { search_rank?: number })[] = scanned
        ? []
        : await window.electron.searchProducts(typed, SUGGESTION_LIMIT)
      clearTyped()
      if (matches.length === 0) {
        toast.error(`Nothing matches "${typed}"`)
        playErrorBeep()
        return
      }
      if (matches.length === 1 || matches[0].search_rank === 0) {
        if (!addToCart(matches[0])) playErrorBeep()
        return
      }
      openList(typed)
    } catch (err) {
      toast.error((err as Error)?.message || 'Could not look that up')
      playErrorBeep()
    }
  }

  // One lookup at a time: the next item is often scanned before the first one is
  // found, and both have to land in the cart in the order they were scanned.
  const queue = useRef(Promise.resolve())
  const handleSubmit = (typed: string, scanned = false): void => {
    queue.current = queue.current.then(() => lookUp(typed, scanned))
  }

  const scan = (code: string): void => {
    // Focus first: leaving a quantity box is what saves the number typed there,
    // and it must be saved before this scan adds one to the same line.
    inputRef.current?.focus()
    setQuery('')
    handleSubmit(code, true)
  }

  /** A pause split the scan if what was typed before it and it are one product's code. */
  const undoIfOneScan = async (code: string, typed: TypedBeforeScan): Promise<boolean> => {
    const product = await findExact(typed.text + code).catch(() => null)
    if (product) typed.undo()
    return product !== null
  }

  useImperativeHandle(ref, () => ({
    undoIfOneScan,
    scan: (code, typed) => {
      if (!typed) {
        scan(code.trim())
        return
      }
      // Decided before the focus moves: if those characters are the start of this
      // code, they must not be saved as a quantity on the way.
      queue.current = queue.current.then(async () => {
        const oneScan = await undoIfOneScan(code, typed)
        inputRef.current?.focus()
        setQuery('')
        await lookUp(oneScan ? typed.text + code : code.trim(), true)
      })
    },
    searchList: async (code, typed) => {
      const oneScan = typed !== null && (await undoIfOneScan(code, typed))
      openList(oneScan ? typed.text + code : code)
    }
  }))

  return (
    <>
      <SearchCombobox<Product>
        size="lg"
        inputRef={inputRef}
        query={query}
        onQueryChange={setQuery}
        // Two letters: one letter matches most of a catalogue and ranks nothing.
        minChars={2}
        fetchItems={(q) => window.electron.searchProducts(q, SUGGESTION_LIMIT)}
        getKey={(p) => p.id}
        renderItem={(p, q) => <ProductOption product={p} query={q} />}
        isItemDisabled={(p) => !p.total_stock || p.total_stock <= 0}
        onSelect={chooseProduct}
        onSubmit={(q) => handleSubmit(q)}
        // Focus comes back here after every tap; the list must not pop up each time.
        openOnFocus={false}
        placeholder="Scan a barcode or type a product name"
        emptyText="No products match"
        footer={(items) =>
          items.length >= SUGGESTION_LIMIT ? 'Keep typing to narrow, or open the full list.' : null
        }
        trailing={
          <InputGroupButton
            size="sm"
            variant="secondary"
            className="h-10 gap-1.5 px-3"
            onClick={() => openList(query)}
          >
            <ListIcon className="size-5" />
            Browse
          </InputGroupButton>
        }
      />

      <SearchModal
        open={searchOpen}
        onClose={closeList}
        search={listSearch}
        onSelect={(product) => {
          closeList()
          chooseProduct(product)
        }}
      />
    </>
  )
}
