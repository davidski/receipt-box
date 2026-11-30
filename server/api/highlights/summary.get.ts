import { aiConfig, itemChanges, spendingPayload, summarizeSpending } from '../../utils/ai'
import { db } from '../../utils/db'
import { buildMonthlySpend, monthlySpendRows, observations, parsePeriod, reportRows } from '../../utils/highlight-spend'
import { spendChanges } from '../../../shared/utils/highlight-reports'

// Contract: { enabled: false } when AI is not configured, else { enabled: true, summary: string | null }.
export default defineEventHandler(async (event) => {
  const config = aiConfig()
  if (!config) return { enabled: false as const }

  const period = parsePeriod(String(getQuery(event).period ?? 'all'))
  const sql = db()
  const [spendRows, rows] = await Promise.all([
    monthlySpendRows(sql, period.startDate, period.endDate),
    reportRows(sql, period.startDate, period.endDate)
  ])
  if (!rows.length) return { enabled: true as const, summary: null }

  const items = observations(rows)
  const payload = spendingPayload(period, buildMonthlySpend(spendRows, period.startDate, period.endDate), spendChanges(items))
  payload.itemChanges = itemChanges(items, payload.recentChanges)
  return { enabled: true as const, summary: await summarizeSpending(config, payload) }
})
