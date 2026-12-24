import { useEffect, useState } from 'react'
import { Controller, useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@renderer/components/ui/dialog'
import { Button } from '@renderer/components/ui/button'
import { Input } from '@renderer/components/ui/input'
import {
  Field,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet
} from '@renderer/components/ui/field'
import { Alert, AlertDescription } from '@renderer/components/ui/alert'
import { Spinner } from '@renderer/components/ui/spinner'
import { Switch } from '@renderer/components/ui/switch'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@renderer/components/ui/select'
import { enterMovesToNextField } from './enter-to-next'
import { FormNumberInput } from './form-controls'
import type { Product, Category, Supplier } from '@renderer/stores/inventoryStore'

const productSchema = z.object({
  name: z.string().min(1, 'Product name is required'),
  generic_name: z.string().optional(),
  barcode: z.string().optional(),
  sku: z.string().optional(),
  category_id: z.string().optional(),
  supplier_id: z.string().optional(),
  cost_price: z.number({ error: 'Enter the cost price' }).min(0, 'Cost price must be positive'),
  unit_price: z.number({ error: 'Enter the unit price' }).min(0, 'Unit price must be positive'),
  reorder_level: z
    .number({ error: 'Enter a reorder level' })
    .int('Whole numbers only')
    .min(0)
    .optional(),
  reorder_qty: z
    .number({ error: 'Enter a reorder quantity' })
    .int('Whole numbers only')
    .min(0)
    .optional(),
  unit: z.string().optional(),
  track_expiry: z.number().optional(),
  is_active: z.number().optional()
})

type ProductFormData = z.infer<typeof productSchema>

interface ProductFormDialogProps {
  open: boolean
  onClose: () => void
  onSubmit: (data: ProductFormData) => Promise<void>
  product?: Product | null
  categories: Category[]
  suppliers: Supplier[]
}

type NumberFieldName = 'cost_price' | 'unit_price' | 'reorder_level' | 'reorder_qty'

/** Select items cannot have an empty value, so "no category/supplier" needs one. */
const NONE = '__none'

const NEW_PRODUCT: Partial<ProductFormData> = {
  name: '',
  generic_name: '',
  barcode: '',
  sku: '',
  category_id: '',
  supplier_id: '',
  reorder_level: 10,
  reorder_qty: 50,
  unit: 'piece',
  track_expiry: 1,
  is_active: 1
}

export function ProductFormDialog({
  open,
  onClose,
  onSubmit,
  product,
  categories,
  suppliers
}: ProductFormDialogProps): React.JSX.Element {
  const {
    register,
    control,
    handleSubmit,
    reset,
    setValue,
    watch,
    formState: { errors, isSubmitting }
  } = useForm<ProductFormData>({
    resolver: zodResolver(productSchema),
    defaultValues: NEW_PRODUCT
  })

  const [submitError, setSubmitError] = useState('')

  // Reset on every open, so values abandoned with Cancel and the old error do
  // not come back.
  useEffect(() => {
    if (!open) return
    if (product) {
      // Optional columns are NULL in the database (imported products have no
      // SKU). Left as null they failed validation and Update did nothing.
      reset({
        name: product.name,
        generic_name: product.generic_name ?? '',
        barcode: product.barcode ?? '',
        sku: product.sku ?? '',
        category_id: product.category_id ?? '',
        supplier_id: product.supplier_id ?? '',
        cost_price: product.cost_price ?? 0,
        unit_price: product.unit_price ?? 0,
        reorder_level: product.reorder_level ?? 10,
        reorder_qty: product.reorder_qty ?? 50,
        unit: product.unit ?? 'piece',
        track_expiry: product.track_expiry ?? 1,
        is_active: product.is_active ?? 1
      })
    } else {
      reset(NEW_PRODUCT)
    }
  }, [open, product, reset])

  // The error belongs to this opening of the form; the next one starts clean.
  const close = (): void => {
    setSubmitError('')
    onClose()
  }

  const handleFormSubmit = async (data: ProductFormData): Promise<void> => {
    setSubmitError('')
    try {
      await onSubmit(data)
    } catch (err) {
      // Keep the user's input on screen. The form used to reset
      // unconditionally, so a duplicate barcode blanked everything
      // with no message shown anywhere.
      setSubmitError((err as Error)?.message || 'Could not save')
    }
  }

  // A failed submit is never silent, even when the bad field is scrolled away.
  const handleInvalid = (): void => setSubmitError('Not saved. Check the highlighted fields.')

  const categoryId = watch('category_id')
  const supplierId = watch('supplier_id')
  const trackExpiry = watch('track_expiry')
  // Deactivated suppliers are not new choices, but an existing value still shows.
  const supplierChoices = suppliers.filter((s) => s.is_active || s.id === product?.supplier_id)

  const textField = (
    name: 'name' | 'generic_name' | 'sku' | 'barcode' | 'unit',
    label: React.ReactNode,
    props: React.ComponentProps<typeof Input> = {}
  ): React.JSX.Element => (
    <Field data-invalid={!!errors[name]}>
      <FieldLabel htmlFor={name}>{label}</FieldLabel>
      <Input id={name} aria-invalid={!!errors[name]} {...props} {...register(name)} />
      <FieldError errors={[errors[name]]} />
    </Field>
  )

  const numberField = (
    name: NumberFieldName,
    label: React.ReactNode,
    opts: { decimal?: boolean; placeholder?: string } = {}
  ): React.JSX.Element => (
    <Field data-invalid={!!errors[name]}>
      <FieldLabel htmlFor={name}>{label}</FieldLabel>
      <Controller
        control={control}
        name={name}
        render={({ field, fieldState }) => (
          <FormNumberInput
            id={name}
            decimal={opts.decimal}
            placeholder={opts.placeholder}
            ref={field.ref}
            name={field.name}
            value={field.value}
            onChange={field.onChange}
            onBlur={field.onBlur}
            aria-invalid={fieldState.invalid}
          />
        )}
      />
      <FieldError errors={[errors[name]]} />
    </Field>
  )

  const required = <span className="text-destructive">*</span>

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent
        className="flex max-h-[92vh] flex-col gap-0 p-0 sm:max-w-3xl"
        keepOpenOnOutsideClick
      >
        <DialogHeader className="border-b p-6 pr-16">
          <DialogTitle className="text-xl font-semibold">
            {product ? 'Edit Product' : 'Add New Product'}
          </DialogTitle>
          <DialogDescription className="text-base">
            {product
              ? 'Update product information, pricing, and stock settings.'
              : 'Add a new product to your inventory with pricing and stock tracking.'}
          </DialogDescription>
        </DialogHeader>

        <form
          onSubmit={handleSubmit(handleFormSubmit, handleInvalid)}
          className="flex min-h-0 flex-1 flex-col"
          noValidate
        >
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-6">
            <FieldGroup className="gap-8">
              <FieldSet>
                <FieldLegend>Product</FieldLegend>
                <div className="grid grid-cols-2 gap-5">
                  {textField('name', <>Product Name {required}</>)}
                  {textField('generic_name', 'Generic Name')}
                  {textField('sku', 'SKU', { autoComplete: 'off' })}
                  {textField('barcode', 'Barcode', {
                    autoComplete: 'off',
                    onKeyDown: enterMovesToNextField
                  })}

                  <Field data-invalid={!!errors.category_id}>
                    <FieldLabel htmlFor="category_id">Category</FieldLabel>
                    <Select
                      value={categoryId || NONE}
                      onValueChange={(value) =>
                        setValue('category_id', value === NONE ? '' : value)
                      }
                    >
                      <SelectTrigger id="category_id" className="w-full">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value={NONE}>None</SelectItem>
                        {categories.map((item) => (
                          <SelectItem key={item.id} value={item.id}>
                            {item.name}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <FieldError errors={[errors.category_id]} />
                  </Field>

                  <Field data-invalid={!!errors.supplier_id}>
                    <FieldLabel htmlFor="supplier_id">Supplier</FieldLabel>
                    <Select
                      value={supplierId || NONE}
                      onValueChange={(value) =>
                        setValue('supplier_id', value === NONE ? '' : value)
                      }
                    >
                      <SelectTrigger id="supplier_id" className="w-full">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value={NONE}>None</SelectItem>
                        {supplierChoices.map((item) => (
                          <SelectItem key={item.id} value={item.id}>
                            {item.name}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <FieldError errors={[errors.supplier_id]} />
                  </Field>
                </div>
              </FieldSet>

              <FieldSet>
                <FieldLegend>Pricing</FieldLegend>
                {/* No per-product tax rate: VAT is one shop-wide rate, set in
                    Settings, and prices are entered VAT-inclusive. */}
                <div className="grid grid-cols-2 gap-5">
                  {numberField('cost_price', <>Cost Price (Rs.) {required}</>, { decimal: true })}
                  {numberField('unit_price', <>Unit Price (Rs.) {required}</>, { decimal: true })}
                </div>
              </FieldSet>

              <FieldSet>
                <FieldLegend>Stock</FieldLegend>
                <div className="grid grid-cols-3 gap-5">
                  {textField('unit', 'Unit', { placeholder: 'e.g., piece, box, bottle' })}
                  {numberField('reorder_level', 'Reorder Level')}
                  {numberField('reorder_qty', 'Reorder Quantity')}
                </div>
                <Field orientation="horizontal">
                  <Switch
                    id="track_expiry"
                    checked={trackExpiry !== 0}
                    onCheckedChange={(on) => setValue('track_expiry', on ? 1 : 0)}
                  />
                  <FieldLabel htmlFor="track_expiry" className="min-h-12 items-center">
                    Track expiry
                  </FieldLabel>
                  <FieldError errors={[errors.track_expiry]} />
                </Field>
              </FieldSet>

              {submitError && (
                <Alert variant="destructive">
                  <AlertDescription className="text-base font-medium">
                    {submitError}
                  </AlertDescription>
                </Alert>
              )}
            </FieldGroup>
          </div>

          <DialogFooter className="border-t p-4 sm:justify-end">
            <Button type="button" variant="outline" size="lg" onClick={close}>
              Cancel
            </Button>
            <Button type="submit" size="lg" className="min-w-44" disabled={isSubmitting}>
              {isSubmitting && <Spinner className="size-5" />}
              {isSubmitting ? 'Saving...' : product ? 'Update Product' : 'Create Product'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
