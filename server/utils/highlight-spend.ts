import type { HighlightObservation } from '../../shared/utils/highlight-reports.ts'
import type { db } from './db'

export type ReportRow = {
  purchasedOn: string | Date
  item: string
  size: string | null
  unit: string | null
  price: string
  costPerUnit: string | null
  saleItem: boolean
  category: string | null
}

export type MonthlySpendRow = { month: string | Date, totalSpent: string }
export type Sql = ReturnType<typeof db>

export type HighlightPeriod = { key: string, startDate: string | null, endDate: string | null }

// Unknown periods fall back to all time. endDate is exclusive.
export function parsePeriod(period: string, today = new Date()): HighlightPeriod {
  if (period === 'current-month' || period === '12m') {
    const currentMonth = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1))
    const start = new Date(currentMonth)
    const end = new Date(currentMonth)

    if (period === 'current-month') {
      end.setUTCMonth(end.getUTCMonth() + 1)
    } else {
      start.setUTCMonth(start.getUTCMonth() - 12)
    }

    return { key: period, startDate: start.toISOString().slice(0, 10), endDate: end.toISOString().slice(0, 10) }
  }
  if (/^\d{4}$/.test(period)) {
    const year = Number(period)
    if (year >= 1900 && year < 9999) return { key: period, startDate: `${year}-01-01`, endDate: `${year + 1}-01-01` }
  }
  return { key: 'all', startDate: null, endDate: null }
}

export function reportingPeriod(startDate: string | null, endDate: string | null) {
  if (!startDate || !endDate) return null
  const inclusiveEnd = new Date(`${endDate}T00:00:00Z`)
  inclusiveEnd.setUTCDate(inclusiveEnd.getUTCDate() - 1)
  return { startDate, endDate: inclusiveEnd.toISOString().slice(0, 10) }
}

export function monthlySpendRows(sql: Sql, startDate: string | null, endDate: string | null) {
  return sql<MonthlySpendRow[]>`
    SELECT date_trunc('month', purchased_on)::date AS month,
      sum(price)::text AS total_spent
    FROM grocery_entry_details
    WHERE NOT non_grocery
      AND (${startDate}::date IS NULL OR purchased_on >= ${startDate}::date)
      AND (${endDate}::date IS NULL OR purchased_on < ${endDate}::date)
    GROUP BY date_trunc('month', purchased_on)
    ORDER BY date_trunc('month', purchased_on)
  `
}

export function reportRows(sql: Sql, startDate: string | null, endDate: string | null) {
  return sql<ReportRow[]>`
    SELECT purchased_on, item, size::text, unit, price::text, cost_per_unit::text, sale_item, category
    FROM grocery_entry_details
    WHERE NOT non_grocery
      AND (${startDate}::date IS NULL OR purchased_on >= ${startDate}::date)
      AND (${endDate}::date IS NULL OR purchased_on < ${endDate}::date)
    ORDER BY purchased_on, id
  `
}

export function observations(rows: ReportRow[]): HighlightObservation[] {
  return rows.map(row => ({
    purchasedOn: row.purchasedOn instanceof Date ? row.purchasedOn.toISOString().slice(0, 10) : String(row.purchasedOn).slice(0, 10),
    item: row.item,
    size: row.size === null ? null : Number(row.size),
    unit: row.unit,
    price: Number(row.price),
    costPerUnit: row.costPerUnit === null ? null : Number(row.costPerUnit),
    saleItem: row.saleItem,
    category: row.category
  }))
}

const monthKey = (value: string | Date) => value instanceof Date
  ? value.toISOString().slice(0, 7) + '-01'
  : String(value).slice(0, 7) + '-01'

// One entry per month in the period, zero-filled; all time spans first to last purchase month.
export function buildMonthlySpend(rows: MonthlySpendRow[], startDate: string | null, endDate: string | null) {
  const spendByMonth = new Map(rows.map(row => [monthKey(row.month), Number(row.totalSpent)]))
  const firstMonth = endDate
    ? `${startDate!.slice(0, 7)}-01`
    : rows[0] ? monthKey(rows[0].month) : null
  let lastMonth = rows.length ? monthKey(rows.at(-1)!.month) : null
  if (endDate) {
    const end = new Date(`${endDate}T00:00:00Z`)
    end.setUTCMonth(end.getUTCMonth() - 1)
    lastMonth = end.toISOString().slice(0, 7) + '-01'
  }

  const monthlySpend: { month: string, totalSpent: number }[] = []
  if (firstMonth && lastMonth) {
    const cursor = new Date(`${firstMonth}T00:00:00Z`)
    const end = new Date(`${lastMonth}T00:00:00Z`)
    while (cursor <= end) {
      const month = cursor.toISOString().slice(0, 7) + '-01'
      monthlySpend.push({ month, totalSpent: spendByMonth.get(month) ?? 0 })
      cursor.setUTCMonth(cursor.getUTCMonth() + 1)
    }
  }
  return monthlySpend
}
