import { createHash } from 'node:crypto'
import type { HighlightObservation, SpendChangePoint } from '../../shared/utils/highlight-reports.ts'
import type { HighlightPeriod } from './highlight-spend.ts'

export type AiConfig = { key: string, model: string, baseUrl: string, reasoningEffort?: string | null }

const systemPrompt = 'You summarize household grocery spending from monthly aggregates. '
  + 'In 2-3 plain sentences, say how recent spending changed or did not, accounting for the reporting period. '
  + 'When itemChanges explain the change, name one or two of those items with their dollar amounts instead of saying the basket was larger or smaller. '
  + 'Mention price versus basket effect when meaningful. Say spending is steady when it is steady. No markdown.'
const cacheLimit = 100

export function aiConfig(env: NodeJS.ProcessEnv = process.env): AiConfig | null {
  const key = env.AI_API_KEY?.trim()
  if (!key) return null
  return {
    key,
    model: env.AI_MODEL?.trim() || 'gpt-6-luna',
    baseUrl: (env.AI_BASE_URL?.trim() || 'https://api.openai.com/v1').replace(/\/+$/, ''),
    // Reasoning models can spend the whole token budget thinking and return no text; empty omits the parameter for providers that reject it.
    reasoningEffort: env.AI_REASONING_EFFORT === undefined ? 'none' : env.AI_REASONING_EFFORT.trim() || null
  }
}

export type SpendingPayload = {
  period: string
  periodLabel: string
  reportingStart: string | null
  reportingEnd: string | null
  monthlyTotals: { month: string, total: number }[]
  recentChanges: { month: string, totalSpent: number, change: number | null, priceEffect: number | null, basketEffect: number | null }[]
  itemChanges?: ItemChange[]
}

export type ItemChange = { item: string, before: number, after: number, purchasesBefore: number, purchasesAfter: number }

// Item-level drivers for the latest month in `recentChanges` versus the month before it:
// the largest spend increases and decreases (3 each, at least $1), whole dollars, names capped at 40 characters.
export function itemChanges(rows: HighlightObservation[], recentChanges: SpendingPayload['recentChanges']): ItemChange[] {
  const latest = recentChanges.at(-1)
  if (!latest || latest.change === null) return []
  const previousDate = new Date(`${latest.month}-01T00:00:00Z`)
  previousDate.setUTCMonth(previousDate.getUTCMonth() - 1)
  const previous = previousDate.toISOString().slice(0, 7)
  const totals = new Map<string, ItemChange>()
  for (const row of rows) {
    const month = row.purchasedOn.slice(0, 7)
    if (month !== latest.month && month !== previous) continue
    const entry = totals.get(row.item) ?? { item: row.item.slice(0, 40), before: 0, after: 0, purchasesBefore: 0, purchasesAfter: 0 }
    if (month === previous) {
      entry.before += row.price
      entry.purchasesBefore += 1
    } else {
      entry.after += row.price
      entry.purchasesAfter += 1
    }
    totals.set(row.item, entry)
  }
  const changed = [...totals.values()]
    .map(entry => ({ ...entry, before: Math.round(entry.before), after: Math.round(entry.after) }))
    .filter(entry => Math.abs(entry.after - entry.before) >= 1)
    .sort((a, b) => (b.after - b.before) - (a.after - a.before))
  const increases = changed.filter(entry => entry.after > entry.before).slice(0, 3)
  const decreases = changed.filter(entry => entry.after < entry.before).slice(-3).reverse()
  return [...increases, ...decreases]
}

const round = (value: number | null) => value === null ? null : Math.round(value)

// Aggregates only: no stores or receipts (item drivers are added separately by itemChanges). Months after `today` are dropped so a partial year is not padded with zeros.
export function spendingPayload(
  { key, startDate, endDate }: HighlightPeriod,
  monthlySpend: { month: string, totalSpent: number }[],
  changes: SpendChangePoint[],
  today = new Date()
): SpendingPayload {
  const todayDate = today.toISOString().slice(0, 10)
  const thisMonth = `${todayDate.slice(0, 7)}-01`
  const months = monthlySpend.filter(entry => entry.month <= thisMonth).slice(-12)
  const partial = endDate !== null && endDate > todayDate
  const periodLabel = key === 'all' ? 'All time'
    : key === 'current-month' ? 'Current month so far (partial month)'
      : key === '12m' ? 'Last 12 complete months'
        : `Calendar year ${key}${partial ? ' so far (partial year)' : ''}`
  let reportingEnd: string | null = null
  if (endDate) {
    const inclusive = new Date(`${endDate}T00:00:00Z`)
    inclusive.setUTCDate(inclusive.getUTCDate() - 1)
    reportingEnd = inclusive.toISOString().slice(0, 10)
    if (reportingEnd > todayDate) reportingEnd = todayDate
  } else {
    const last = months.at(-1)?.month
    if (last) {
      const monthEnd = new Date(`${last}T00:00:00Z`)
      monthEnd.setUTCMonth(monthEnd.getUTCMonth() + 1, 0)
      reportingEnd = monthEnd.toISOString().slice(0, 10)
      if (reportingEnd > todayDate) reportingEnd = todayDate
    }
  }
  return {
    period: key,
    periodLabel,
    reportingStart: startDate ?? monthlySpend[0]?.month ?? null,
    reportingEnd,
    monthlyTotals: months.map(entry => ({ month: entry.month.slice(0, 7), total: Math.round(entry.totalSpent) })),
    recentChanges: changes.filter(entry => entry.month <= thisMonth).slice(-3).map(entry => ({
      month: entry.month.slice(0, 7),
      totalSpent: Math.round(entry.totalSpent),
      change: round(entry.change),
      priceEffect: round(entry.priceEffect),
      basketEffect: round(entry.basketEffect)
    }))
  }
}

// ponytail: per-process and lost on restart; Postgres is the upgrade if summaries should survive deploys.
const cache = new Map<string, string>()
const inflight = new Map<string, Promise<string | null>>()

async function request(config: AiConfig, body: string): Promise<string | null> {
  try {
    const response = await fetch(`${config.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.key}` },
      body,
      signal: AbortSignal.timeout(8000)
    })
    if (!response.ok) return null
    const data = await response.json() as { choices?: { message?: { content?: unknown } }[] }
    const content = data?.choices?.[0]?.message?.content
    return typeof content === 'string' && content.trim() ? content.trim() : null
  } catch {
    return null
  }
}

export function clearSummaryCache() {
  cache.clear()
  inflight.clear()
}

export async function summarizeSpending(config: AiConfig, payload: SpendingPayload): Promise<string | null> {
  const content = JSON.stringify(payload)
  const id = createHash('sha256').update(config.model + content).digest('hex')
  const cached = cache.get(id)
  if (cached !== undefined) {
    cache.delete(id)
    cache.set(id, cached)
    return cached
  }
  const pending = inflight.get(id)
  if (pending) return pending

  const body = JSON.stringify({
    model: config.model,
    max_completion_tokens: 1000,
    ...(config.reasoningEffort ? { reasoning_effort: config.reasoningEffort } : {}),
    messages: [{ role: 'system', content: systemPrompt }, { role: 'user', content }]
  })
  const promise = request(config, body).then((text) => {
    if (text !== null) {
      cache.set(id, text)
      if (cache.size > cacheLimit) cache.delete(cache.keys().next().value!)
    }
    return text
  }).finally(() => inflight.delete(id))
  inflight.set(id, promise)
  return promise
}
