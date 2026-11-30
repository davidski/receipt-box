import { spendChanges } from '../../shared/utils/highlight-reports.ts'
import { itemChanges, spendingPayload } from './ai.ts'
import { buildMonthlySpend, monthlySpendRows, observations, parsePeriod, reportRows } from './highlight-spend.ts'
import { itemSuggestions } from './item-suggestions.ts'
import { priceLines } from './price-lines.ts'
import type { db } from './db'

type Sql = ReturnType<typeof db>
export type ToolResult = { rows: unknown[], truncated: boolean, items?: string[] }
type Args = Record<string, unknown>

const rowCap = 200
const cap = (rows: unknown[]): ToolResult => ({ rows: rows.slice(0, rowCap), truncated: rows.length > rowCap })
const dateParam = { type: ['string', 'null'], description: 'YYYY-MM-DD, inclusive; null for no bound' }

function text(args: Args, key: string) {
  const value = args[key]
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${key} must be a non-empty string`)
  return value.trim()
}

function number(args: Args, key: string, fallback: number) {
  const value = args[key]
  if (value === null || value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new Error(`${key} must be a non-negative number`)
  return value
}

// Date bounds are inclusive for the model; queries take an exclusive end.
function range(args: Args) {
  const bound = (key: string, extraDays: number) => {
    const value = args[key]
    if (value === null || value === undefined) return null
    const date = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T00:00:00Z`) : null
    if (!date || Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) throw new Error(`${key} must be a YYYY-MM-DD date or null`)
    date.setUTCDate(date.getUTCDate() + extraDays)
    return date.toISOString().slice(0, 10)
  }
  return { start: bound('start', 0), end: bound('end', 1) }
}

const cents = (value: unknown) => value === null || value === undefined ? null : Math.round(Number(value) * 100) / 100
const unitPrice = (value: unknown) => value === null || value === undefined ? null : Math.round(Number(value) * 10000) / 10000

const tools: Record<string, {
  description: string
  parameters: Record<string, unknown>
  run: (sql: Sql, args: Args) => Promise<ToolResult>
}> = {
  search_items: {
    description: 'Find purchased items whose name contains the query, with the latest store, size, unit, price and category. Use it to get exact item names.',
    parameters: { query: { type: 'string' } },
    async run(sql, args) {
      const rows = await itemSuggestions(sql, text(args, 'query'), rowCap + 1)
      return cap(rows.map(row => ({ ...row, price: cents(row.price), costPerUnit: unitPrice(row.costPerUnit) })))
    }
  },
  price_history: {
    description: 'Normalized unit prices (per 100 g, per 100 mL, each, or per unit) for one item in date order, oldest first, and whether each purchase was on sale.',
    parameters: { item: { type: 'string' }, start: dateParam, end: dateParam },
    async run(sql, args) {
      const item = text(args, 'item')
      const line = (await priceLines(sql, [item], range(args))).get(item.toLowerCase())
      return cap((line?.values ?? []).map((value, index) => ({ purchase: index + 1, unitPrice: unitPrice(value), sale: line!.sale[index] })))
    }
  },
  price_anomalies: {
    description: 'Purchases in the range whose unit price is more than threshold_pct above the item\'s median regular (non-sale) unit price over the prior 365 days, which needs at least 3 prior purchases in the same unit. Most overpriced first.',
    parameters: { start: dateParam, end: dateParam, threshold_pct: { type: ['number', 'null'], description: 'Default 25' } },
    async run(sql, args) {
      const { start, end } = range(args)
      const threshold = number(args, 'threshold_pct', 25)
      const rows = await sql`
        WITH purchases AS (
          SELECT id, item, location, purchased_on, price, cost_per_unit, sale_item,
            lower(item) AS item_key, upper(coalesce(unit, '')) AS unit_key
          FROM grocery_entry_details
          WHERE NOT non_grocery AND cost_per_unit IS NOT NULL
        )
        SELECT cur.item, cur.location AS store, cur.purchased_on AS date, cur.price AS paid,
          cur.cost_per_unit AS paid_unit_price, prior.median AS median_unit_price,
          round((cur.cost_per_unit / prior.median - 1) * 100, 1) AS pct_over
        FROM purchases cur
        CROSS JOIN LATERAL (
          SELECT (percentile_cont(0.5) WITHIN GROUP (ORDER BY p.cost_per_unit))::numeric AS median, count(*) AS observations
          FROM purchases p
          WHERE p.item_key = cur.item_key AND p.unit_key = cur.unit_key AND NOT p.sale_item
            AND p.purchased_on >= cur.purchased_on - 365 AND p.purchased_on < cur.purchased_on
        ) prior
        WHERE (${start}::date IS NULL OR cur.purchased_on >= ${start}::date)
          AND (${end}::date IS NULL OR cur.purchased_on < ${end}::date)
          AND prior.observations >= 3 AND prior.median > 0
          AND cur.cost_per_unit > prior.median * (1 + ${threshold}::numeric / 100)
        ORDER BY pct_over DESC, cur.purchased_on DESC, cur.id
        LIMIT ${rowCap + 1}
      `
      return cap(rows.map(row => ({
        ...row, date: String(row.date instanceof Date ? row.date.toISOString() : row.date).slice(0, 10),
        paid: cents(row.paid), paidUnitPrice: unitPrice(row.paidUnitPrice), medianUnitPrice: unitPrice(row.medianUnitPrice), pctOver: Number(row.pctOver)
      })))
    }
  },
  store_price_gaps: {
    description: 'Items bought at 2+ stores in the range: the store with the lowest median unit price, and potential_savings, the dollars overpaid on purchases elsewhere versus that median. Biggest savings first.',
    parameters: { start: dateParam, end: dateParam, min_purchases: { type: ['number', 'null'], description: 'Minimum purchases of the item in the range; default 2' } },
    async run(sql, args) {
      const { start, end } = range(args)
      const minPurchases = number(args, 'min_purchases', 2)
      const rows = await sql`
        WITH purchases AS (
          SELECT lower(item) AS item_key, item, location, price, size, cost_per_unit,
            upper(coalesce(unit, '')) AS unit_key,
            CASE WHEN lower(unit) IN ('g', 'ml') THEN 100 ELSE 1 END AS per
          FROM grocery_entry_details
          WHERE NOT non_grocery AND cost_per_unit IS NOT NULL AND size > 0
            AND (${start}::date IS NULL OR purchased_on >= ${start}::date)
            AND (${end}::date IS NULL OR purchased_on < ${end}::date)
        ), eligible AS (
          SELECT item_key, unit_key FROM purchases
          GROUP BY item_key, unit_key
          HAVING count(DISTINCT location) >= 2 AND count(*) >= ${minPurchases}
        ), store_medians AS (
          SELECT item_key, unit_key, location, percentile_cont(0.5) WITHIN GROUP (ORDER BY cost_per_unit) AS median
          FROM purchases JOIN eligible USING (item_key, unit_key)
          GROUP BY item_key, unit_key, location
        ), cheapest AS (
          SELECT DISTINCT ON (item_key, unit_key) item_key, unit_key, location AS cheapest_store, median AS cheapest_median
          FROM store_medians
          ORDER BY item_key, unit_key, median, location
        )
        SELECT max(p.item) AS item, nullif(p.unit_key, '') AS unit, c.cheapest_store, c.cheapest_median AS cheapest_median_unit_price,
          count(*)::int AS purchases_elsewhere,
          sum(greatest(p.price - c.cheapest_median * p.size / p.per, 0)) AS potential_savings
        FROM purchases p
        JOIN cheapest c USING (item_key, unit_key)
        WHERE p.location <> c.cheapest_store
        GROUP BY p.item_key, p.unit_key, c.cheapest_store, c.cheapest_median
        HAVING sum(greatest(p.price - c.cheapest_median * p.size / p.per, 0)) > 0
        ORDER BY potential_savings DESC, item
        LIMIT ${rowCap + 1}
      `
      return cap(rows.map(row => ({
        ...row, cheapestMedianUnitPrice: unitPrice(row.cheapestMedianUnitPrice), potentialSavings: cents(row.potentialSavings)
      })))
    }
  },
  spending_changes: {
    description: 'Monthly spending totals, the last three month-over-month changes split into price and basket effects, and the items driving the latest change. period is all, current-month, 12m, or a year such as 2025.',
    parameters: { period: { type: 'string' } },
    async run(sql, args) {
      const period = parsePeriod(text(args, 'period'))
      const [spendRows, rows] = await Promise.all([
        monthlySpendRows(sql, period.startDate, period.endDate),
        reportRows(sql, period.startDate, period.endDate)
      ])
      const items = observations(rows)
      const payload = spendingPayload(period, buildMonthlySpend(spendRows, period.startDate, period.endDate), spendChanges(items))
      payload.itemChanges = itemChanges(items, payload.recentChanges)
      return { rows: [payload], truncated: false }
    }
  }
}

const sqlTool = {
  description: 'Run one read-only SELECT against the views described in the instructions. Returns up to 200 rows. Prefer the other tools when one fits.',
  parameters: { query: { type: 'string' } }
}

export function askToolDefs(sqlEnabled: boolean) {
  return Object.entries({ ...tools, ...(sqlEnabled ? { run_sql: sqlTool } : {}) }).map(([name, tool]) => ({
    type: 'function' as const,
    name,
    description: tool.description,
    strict: true as const,
    parameters: {
      type: 'object',
      properties: tool.parameters,
      required: Object.keys(tool.parameters),
      additionalProperties: false
    }
  }))
}

// Executes in a read-only transaction as the limited role; a second statement is rejected because bound parameters force the extended protocol.
export async function runSql(aiSql: Sql, query: string): Promise<ToolResult> {
  const statement = query.trim().replace(/;\s*$/, '').trim()
  const rows = await aiSql.begin('read only', async (tx) => {
    await tx`SET LOCAL statement_timeout = '5s'`
    return tx.unsafe(`SELECT * FROM (${statement}\n) q LIMIT ${rowCap + 1}`, [])
  })
  return cap([...rows])
}

// Distinct item names in a result (max 50) so the UI can link them; spending_changes names are capped at 40 characters.
export function itemNames(name: string, args: Args, rows: unknown[]): string[] {
  const names = new Set<string>()
  const add = (value: unknown) => { if (typeof value === 'string' && value.trim()) names.add(value) }
  if (name === 'price_history' && rows.length) add(args.item)
  for (const row of rows as Record<string, unknown>[]) {
    add(name === 'search_items' ? row.value : row.item)
    if (Array.isArray(row.itemChanges)) for (const change of row.itemChanges) add(change?.item)
  }
  return [...names].slice(0, 50)
}

// Throws on bad arguments or database errors; streamAsk reports those to the model as { error }.
export async function runAskTool(sql: Sql, aiSql: Sql | undefined, name: string, args: Args): Promise<ToolResult> {
  let result: ToolResult
  if (name === 'run_sql' && aiSql) {
    result = await runSql(aiSql, text(args, 'query'))
  } else {
    const tool = Object.hasOwn(tools, name) ? tools[name] : undefined
    if (!tool) throw new Error(`Unknown tool ${name}`)
    result = await tool.run(sql, args)
  }
  return { ...result, items: itemNames(name, args, result.rows) }
}
