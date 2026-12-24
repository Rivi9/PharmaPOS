/* eslint-disable @typescript-eslint/explicit-function-return-type -- plain .mjs, no annotations */
// Runs main-process services against the app's REAL schema, in memory.
//
// The services reach the database through getDatabase(), which needs Electron.
// Here that module is swapped for one returning `globalThis.__testDb` (and the
// logger for one that writes nothing), and the schema comes from the app's own
// initDb, migrations included, so a query that names a column that does not exist
// fails here too.
//
// node:sqlite rather than better-sqlite3: the project's copy may be built for
// Electron's ABI. `openAppDb` gives it the few better-sqlite3 methods the services
// use.

import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')

/**
 * Re-run the calling test file in the shop's timezone, UTC+5:30, where a sale at
 * 00:30 is the previous day in UTC. (TZ cannot be set this way on Windows.)
 */
export function runInColombo(importMetaUrl) {
  if (process.platform === 'win32' || process.env.TZ === 'Asia/Colombo') return
  const r = spawnSync(process.execPath, [fileURLToPath(importMetaUrl)], {
    stdio: 'inherit',
    env: { ...process.env, TZ: 'Asia/Colombo' }
  })
  process.exit(r.status ?? 1)
}

/** Bundle source files (`{ name: 'src/…' }`) and load them. */
export async function loadSources(sources) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'pharmapos-unit-'))
  const { build } = createRequire(path.join(ROOT, 'package.json'))('esbuild')
  await build({
    entryPoints: Object.fromEntries(
      Object.entries(sources).map(([name, file]) => [name, path.join(ROOT, file)])
    ),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outdir: work,
    logLevel: 'error',
    // Type-only at runtime here: initDb is handed an open connection.
    external: ['better-sqlite3', 'electron'],
    nodePaths: [path.join(ROOT, 'node_modules')],
    plugins: [
      {
        name: 'app-db',
        setup(b) {
          const stubs = {
            database: `export const getDatabase = () => globalThis.__testDb
              export const generateId = () => crypto.randomUUID()`,
            // Needs Electron's paths, and would write log files.
            logger: `export const logInfo = () => {}, logWarn = () => {}, logError = console.error`
          }
          b.onResolve({ filter: /(^|\/)(database|logger)$/ }, (a) => ({
            path: path.basename(a.path),
            namespace: 'stub'
          }))
          b.onLoad({ filter: /.*/, namespace: 'stub' }, (a) => ({ contents: stubs[a.path] }))
          // Vite's `?raw` import, used for the baseline schema.
          b.onResolve({ filter: /\?raw$/ }, (a) => ({
            path: path.resolve(a.resolveDir, a.path.replace('?raw', '')),
            namespace: 'raw'
          }))
          b.onLoad({ filter: /.*/, namespace: 'raw' }, (a) => ({
            contents: fs.readFileSync(a.path, 'utf8'),
            loader: 'text'
          }))
        }
      }
    ]
  })
  // drizzle's better-sqlite3 driver requires the module by name; never used.
  fs.mkdirSync(path.join(work, 'node_modules/better-sqlite3'), { recursive: true })
  fs.writeFileSync(path.join(work, 'node_modules/better-sqlite3/index.js'), 'module.exports = {}')
  const require_ = createRequire(path.join(work, 'x.js'))
  const loaded = Object.fromEntries(
    Object.keys(sources).map((name) => [name, require_(`./${name}.js`)])
  )
  fs.rmSync(work, { recursive: true, force: true })
  return loaded
}

/** An empty database with the app's schema, made current for getDatabase(). */
export function openAppDb(initDb) {
  const raw = new DatabaseSync(':memory:')
  const db = {
    open: true,
    prepare: (sql) => raw.prepare(sql),
    exec: (sql) => raw.exec(sql),
    pragma: (sql, options) => {
      if (!options?.simple) return raw.exec(`PRAGMA ${sql}`)
      return Object.values(raw.prepare(`PRAGMA ${sql}`).get())[0]
    },
    transaction: (fn) => () => {
      raw.exec('BEGIN')
      try {
        const result = fn()
        raw.exec('COMMIT')
        return result
      } catch (error) {
        raw.exec('ROLLBACK')
        throw error
      }
    }
  }
  initDb(db)
  raw.exec(`
    INSERT INTO users (id, username, password_hash, full_name, role, created_at, updated_at)
      VALUES ('u1', 'u1', 'x', 'Kamala Cashier', 'admin', 'x', 'x');
    INSERT INTO shifts (id, user_id, started_at, opening_cash)
      VALUES ('shift', 'u1', '2026-11-01 03:00:00', 5000);
    INSERT INTO categories (id, name, created_at) VALUES ('c1', 'Antibiotics', 'x'), ('c2', 'Pain', 'x');
  `)
  globalThis.__testDb = db
  return db
}

/** `check(name, actual, expected)` compares as JSON; `finish()` reports and exits. */
export function checker() {
  let pass = 0
  const failures = []
  return {
    check(name, actual, expected) {
      if (JSON.stringify(actual) === JSON.stringify(expected)) {
        pass++
        console.log(`  ok   ${name}`)
      } else {
        failures.push(name)
        console.log(
          `  FAIL ${name} → got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`
        )
      }
    },
    finish() {
      console.log(`\n${pass} passed, ${failures.length} failed`)
      if (failures.length) {
        console.log('Failed:\n  ' + failures.join('\n  '))
        process.exit(1)
      }
    }
  }
}

export function insertProduct(db, id, { name = id, category = 'c1', cost = 80, active = 1 } = {}) {
  db.prepare(
    `INSERT INTO products (id, name, category_id, cost_price, unit_price, is_active, created_at, updated_at)
     VALUES (?, ?, ?, ?, 118, ?, 'x', 'x')`
  ).run(id, name, category, cost, active)
}

let receipt = 0

/**
 * A sale as createSale stores it. `lines`: `{ product, quantity, total, cost, tax,
 * discount, batches: [[batchId, quantity, cost]] }`, `total` before the discount.
 */
export function insertSale(
  db,
  { id, at, lines, method = 'cash', status = 'completed', shift = 'shift' }
) {
  const sum = (key) => Math.round(lines.reduce((s, l) => s + (l[key] ?? 0), 0) * 100) / 100
  const total = Math.round((sum('total') - sum('discount')) * 100) / 100
  const createdAt = at instanceof Date ? at.toISOString() : at
  db.prepare(
    `INSERT INTO sales (id, receipt_number, shift_id, user_id, subtotal, tax_amount, discount_amount,
                        total, payment_method, cash_received, card_received, status, created_at)
     VALUES (?, ?, ?, 'u1', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    `R-${++receipt}`,
    shift,
    sum('total'),
    sum('tax'),
    sum('discount'),
    total,
    method,
    method === 'cash' ? total : 0,
    method === 'card' ? total : 0,
    status,
    createdAt
  )
  lines.forEach((l, i) => {
    const cost = l.cost ?? 80
    db.prepare(
      `INSERT INTO sale_items (id, sale_id, product_id, batch_id, quantity, unit_price, cost_price,
                               tax_rate, tax_amount, discount_amount, line_total, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 18, ?, ?, ?, ?)`
    ).run(
      `${id}-${i}`,
      id,
      l.product,
      l.batches?.[0][0] ?? null,
      l.quantity,
      l.total / l.quantity,
      cost,
      l.tax ?? 0,
      l.discount ?? 0,
      l.total,
      createdAt
    )
    for (const [batch, quantity, batchCost] of l.batches ?? []) {
      db.prepare(
        `INSERT INTO sale_item_batches (id, sale_id, sale_item_id, batch_id, product_id, quantity,
                                        cost_price, selling_price, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        `${id}-${i}-${batch}`,
        id,
        `${id}-${i}`,
        batch,
        l.product,
        quantity,
        batchCost ?? cost,
        l.total / l.quantity,
        createdAt
      )
    }
  })
}

/**
 * A refund as createRefund stores it. `items`: `[[productId, quantity, saleItemId]]`.
 * Leave the sale line out for a refund from before it was recorded.
 */
export function insertRefund(
  db,
  { id, sale, at, items, total, tax = 0, cash = total, restock = 1, shift = 'shift', full = false }
) {
  db.prepare(
    `INSERT INTO sale_refunds (id, sale_id, user_id, items, total_refunded, tax_refunded,
                               cash_refunded, restock, shift_id, created_at)
     VALUES (?, ?, 'u1', ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    sale,
    JSON.stringify(
      items.map(([product_id, quantity, sale_item_id]) => ({ sale_item_id, product_id, quantity }))
    ),
    total,
    tax,
    cash,
    restock,
    shift,
    at instanceof Date ? at.toISOString() : at
  )
  if (full) db.prepare(`UPDATE sales SET status = 'refunded' WHERE id = ?`).run(sale)
}
