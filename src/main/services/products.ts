import { eq, and, sql, asc } from 'drizzle-orm'
import { getDb } from '../db/index'
import { getDatabase } from './database'
import { products } from '../db/schema'
import type { Product, NewProduct } from '../db/schema'
import {
  productSearchQuery,
  sellableBatch,
  sellableStockSql,
  FEFO_ORDER,
  NEAREST_EXPIRY_SQL,
  TILL_PRICE_SQL
} from '../../shared/product-search'

export type { Product, NewProduct }

/**
 * R1: the POS shows and charges the selling price of the batch FEFO will draw
 * from next, falling back to the product price when that batch has none set.
 * Applied here rather than in SQL so it cannot collide with `p.*`'s unit_price.
 */
function withBatchPrice<T>(row: T): T {
  // These rows come from raw SQL, so they are snake_case at runtime even though
  // they are cast to the camelCase Drizzle `Product` type.
  const r = row as unknown as { unit_price?: number; batch_unit_price?: number | null }
  if (r.batch_unit_price != null) r.unit_price = r.batch_unit_price
  delete r.batch_unit_price
  return row
}

/** Stock, price and expiry as the till quotes them, over alias `p` (products). */
const TILL_QUOTE_COLUMNS = `
      ${sellableStockSql('p.id')} AS total_stock,
      ${TILL_PRICE_SQL} AS batch_unit_price,
      ${NEAREST_EXPIRY_SQL} AS nearest_expiry`

/**
 * Get all active products ordered by name
 */
export function getProducts(): Product[] {
  return getDb()
    .select()
    .from(products)
    .where(eq(products.isActive, 1))
    .orderBy(asc(products.name))
    .all()
}

/**
 * Ranked, multi-word product search for the till. See src/shared/product-search.ts
 * for the matching and ranking rules.
 */
export function searchProducts(
  query: string,
  limit = 20
): (Product & { total_stock: number; nearest_expiry: string | null })[] {
  const built = productSearchQuery(query, { limit: Math.min(Math.max(1, limit), 50) })
  if (!built) return []
  const results = getDatabase()
    .prepare(built.sql)
    .all(...built.params) as (Product & {
    total_stock: number
    nearest_expiry: string | null
    search_rank?: number
  })[]
  return results.map(withBatchPrice)
}

/**
 * Get product by ID
 */
export function getProductById(id: string): Product | null {
  const result = getDb().select().from(products).where(eq(products.id, id)).get()
  return result ?? null
}

/**
 * Get product by exact barcode match
 */
export function getProductByBarcode(
  barcode: string
): (Product & { total_stock: number; nearest_expiry: string | null }) | null {
  const db = getDatabase()

  const result = db
    .prepare(
      `
    SELECT
      p.*,${TILL_QUOTE_COLUMNS}
    FROM products p
    WHERE p.is_active = 1 AND p.barcode = ?
    GROUP BY p.id
  `
    )
    .get(barcode) as (Product & { total_stock: number; nearest_expiry: string | null }) | undefined

  return result ? withBatchPrice(result) : null
}

/**
 * Create a new product
 */
export function createProduct(data: Omit<NewProduct, 'id' | 'createdAt' | 'updatedAt'>): Product {
  const now = new Date().toISOString()
  const id = crypto.randomUUID()

  getDb()
    .insert(products)
    .values({ ...data, id, createdAt: now, updatedAt: now })
    .run()

  const created = getProductById(id)
  if (!created) throw new Error('Failed to retrieve created product')
  return created
}

/**
 * Update an existing product
 */
export function updateProduct(
  id: string,
  data: Partial<Omit<NewProduct, 'id' | 'createdAt'>>
): Product {
  const now = new Date().toISOString()

  getDb()
    .update(products)
    .set({ ...data, updatedAt: now })
    .where(eq(products.id, id))
    .run()

  const updated = getProductById(id)
  if (!updated) throw new Error('Failed to retrieve updated product')
  return updated
}

/**
 * Soft-delete a product (set is_active = 0)
 */
export function deleteProduct(id: string): void {
  const now = new Date().toISOString()

  getDb().update(products).set({ isActive: 0, updatedAt: now }).where(eq(products.id, id)).run()
}

/**
 * Get products where current stock is at or below the reorder level
 */
export function getLowStockProducts(): {
  id: string
  name: string
  reorderLevel: number
  currentStock: number
}[] {
  return getDb()
    .select({
      id: products.id,
      name: products.name,
      reorderLevel: products.reorderLevel,
      currentStock: sql<number>`COALESCE((SELECT SUM(quantity) FROM stock_batches WHERE product_id = ${products.id} AND quantity > 0), 0)`
    })
    .from(products)
    .where(
      and(
        eq(products.isActive, 1),
        sql`COALESCE((SELECT SUM(quantity) FROM stock_batches WHERE product_id = ${products.id} AND quantity > 0), 0) <= ${products.reorderLevel}`
      )
    )
    .all()
}

/**
 * Get top 8 quick items (best sellers from last 7 days)
 */
export function getQuickItems(): (Product & {
  total_stock: number
  nearest_expiry: string | null
  sales_7d: number
})[] {
  const db = getDatabase()

  const results = db
    .prepare(
      `
    SELECT
      p.*,${TILL_QUOTE_COLUMNS},
      COALESCE((
        SELECT SUM(d.quantity_sold) FROM product_sales_daily d
        WHERE d.product_id = p.id AND d.date >= date('now','localtime','-7 days')
      ), 0) as sales_7d
    FROM products p
    WHERE p.is_active = 1
    ORDER BY sales_7d DESC, p.name ASC
    LIMIT 8
  `
    )
    .all() as (Product & { total_stock: number; nearest_expiry: string | null; sales_7d: number })[]

  return results.map(withBatchPrice)
}

/**
 * Get products with their total stock quantity (for inventory views)
 */
export function getProductsWithStock(): (Product & {
  total_stock: number
  nearest_expiry: string | null
})[] {
  const db = getDatabase()

  return db
    .prepare(
      `
    SELECT
      p.*,${TILL_QUOTE_COLUMNS}
    FROM products p
    WHERE p.is_active = 1
    GROUP BY p.id
    ORDER BY p.name ASC
  `
    )
    .all() as (Product & { total_stock: number; nearest_expiry: string | null })[]
}

/**
 * Check stock availability for a product
 */
export function checkStockAvailability(productId: string): {
  available: number
  batches: { id: string; quantity: number; expiry_date: string | null }[]
} {
  const db = getDatabase()

  const batches = db
    .prepare(
      `
    SELECT b.id, b.quantity, b.expiry_date
    FROM stock_batches b
    -- The same definition of "sellable" that deductStockFEFO uses. Counting
    -- expired batches here meant the pre-payment check passed and the commit
    -- then failed on the same stock, which reads as a random refusal.
    WHERE ${sellableBatch('?')}
    ORDER BY ${FEFO_ORDER}
  `
    )
    .all(productId) as { id: string; quantity: number; expiry_date: string | null }[]

  const available = batches.reduce((sum, batch) => sum + batch.quantity, 0)

  return { available, batches }
}
