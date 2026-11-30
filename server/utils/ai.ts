import { createHash } from 'node:crypto'
import type { HighlightObservation, SpendChangePoint } from '../../shared/utils/highlight-reports.ts'
import type { HighlightPeriod } from './highlight-spend.ts'
import { categoryKey } from '../../shared/utils/category.ts'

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

const reasoningParam = (config: AiConfig) => config.reasoningEffort ? { reasoning: { effort: config.reasoningEffort } } : {}

async function request(config: AiConfig, body: string): Promise<string | null> {
  try {
    const response = await fetch(`${config.baseUrl}/responses`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.key}` },
      body,
      signal: AbortSignal.timeout(8000)
    })
    if (!response.ok) return null
    const data = await response.json() as { output_text?: unknown, output?: { content?: { type?: string, text?: unknown }[] }[] }
    const content = typeof data?.output_text === 'string'
      ? data.output_text
      : (data?.output ?? []).flatMap(item => item.content ?? []).map(part => part.type === 'output_text' && typeof part.text === 'string' ? part.text : '').join('')
    return content.trim() || null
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
    instructions: systemPrompt,
    input: content,
    max_output_tokens: 1000,
    ...reasoningParam(config)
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

export async function suggestItemCategory(config: AiConfig, item: string, examples: { category: string, item: string }[], categories: string[]) {
  if (!categories.length || !examples.length) return null
  const text = await request(config, JSON.stringify({
    model: config.model,
    instructions: 'Choose the best matching category for the item. Use only the supplied categories and examples. Return only the exact category name, or NONE if there is no clear match.',
    input: JSON.stringify({ item, categories, examples }),
    // Reasoning tokens count against this cap; too low leaves no room for the answer.
    max_output_tokens: 1000,
    ...reasoningParam(config)
  }))
  // A provider failure must not look like "no match", or clients would cache it as a final answer.
  if (text === null) throw new Error('Category suggestion provider failed')
  return categories.find(category => categoryKey(category) === categoryKey(text)) ?? null
}

// ---- Ask: streamed tool-calling chat over the Responses API ----

export type AskMessage = { role: 'user' | 'assistant', content: string }
export type AskToolDef = { type: 'function', name: string, description: string, parameters: Record<string, unknown>, strict: true }
export type AskToolResult = { rows: unknown[], truncated: boolean, items?: string[] }
export type AskEvent =
  | { event: 'text', data: { delta: string } }
  | { event: 'tool', data: { name: string, args: unknown, rows: number, truncated: boolean, items?: string[], error?: string } }
  | { event: 'done', data: Record<string, never> }
  | { event: 'error', data: { message: string } }

const maxRounds = 6
const historyLimit = 20

const viewSchemas = `

You can also call run_sql with one read-only SELECT (Postgres) over these views:
grocery_entry_details(id, receipt_id, purchased_on date, item, location /* store */, size, unit, price, cost_per_unit /* per 100 for g and ml, else per unit */, sale_item bool, non_grocery bool, notes, category, position)
grocery_receipt_details(id, purchased_on date, location, created_at, updated_at)
grocery_categories(id, name, normalized_name)
Exclude non_grocery rows from spending questions.`

export function askInstructions(sqlEnabled: boolean) {
  return 'You answer questions about the user\'s grocery receipts. Always ground answers in tool results; never invent prices, stores, or dates. '
    + 'Use high-level tools first, especially search_items to find exact item names. For spending changes between two named months, use spending_comparison; for broader trends use spending_changes. Batch independent item lookups into one search_items call using queries. Gather the needed evidence, then answer from those results without repeating searches unless they leave a specific gap. Dates are YYYY-MM-DD and today is ' + new Date().toISOString().slice(0, 10) + '. '
    + 'Amounts are dollars. Unit prices are per 100 g, per 100 mL, each, or per unit. Answer in short plain text with no markdown. '
    + 'If the data cannot answer the question, say so.'
    + (sqlEnabled ? viewSchemas : '')
}

type PendingCall = { callId: string, name: string, args?: string }

// Reads server-sent events from a Responses stream; `idle` runs on every chunk so a stalled provider can be cut off.
async function* sseEvents(body: ReadableStream<Uint8Array>, idle: () => void): AsyncGenerator<{ type?: string, [key: string]: any }> {
  const decoder = new TextDecoder()
  const reader = body.getReader()
  try {
    let buffer = ''
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      const chunk = next.value
      idle()
      buffer += decoder.decode(chunk, { stream: true })
      let end: number
      while ((end = buffer.search(/\r?\n\r?\n/)) !== -1) {
        const block = buffer.slice(0, end)
        buffer = buffer.slice(end).replace(/^\r?\n\r?\n/, '')
        const data = block.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')
        if (!data || data === '[DONE]') continue
        let parsed
        try { parsed = JSON.parse(data) } catch { continue } // a malformed event is skipped; the stream-level checks still apply
        yield parsed
      }
    }
  } finally {
    reader.cancel().catch(() => {}) // an early return stops reading the provider
  }
}

export async function streamAsk(config: AiConfig, { messages, tools, runTool, emit, signal, instructions = askInstructions(false), idleMs = 30_000 }: {
  messages: AskMessage[]
  tools: AskToolDef[]
  runTool: (name: string, args: Record<string, unknown>) => Promise<AskToolResult>
  emit: (event: AskEvent['event'], data: AskEvent['data']) => void
  signal?: AbortSignal
  instructions?: string
  idleMs?: number
}): Promise<void> {
  const controller = new AbortController()
  let idledOut = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const arm = () => {
    clearTimeout(timer)
    timer = setTimeout(() => { idledOut = true; controller.abort() }, idleMs)
  }
  const onAbort = () => controller.abort()
  signal?.addEventListener('abort', onAbort)
  if (signal?.aborted) controller.abort()

  const fail = (message: string) => emit('error', { message })
  let input: unknown = messages.slice(-historyLimit).map(({ role, content }) => ({ role, content }))
  let previous: string | undefined
  try {
    for (let round = 0; round < maxRounds; round++) {
      arm()
      const response = await fetch(`${config.baseUrl}/responses`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.key}` },
        body: JSON.stringify({
          model: config.model,
          instructions,
          input,
          tools,
          stream: true,
          max_output_tokens: 4000,
          ...(previous ? { previous_response_id: previous } : {}),
          ...reasoningParam(config)
        }),
        signal: controller.signal
      })
      if (!response.ok || !response.body) return fail(`AI request failed (${response.status})`)

      const calls = new Map<string, PendingCall>()
      let completedId: string | undefined
      for await (const event of sseEvents(response.body, arm)) {
        if (event.type === 'response.output_text.delta' && typeof event.delta === 'string') {
          emit('text', { delta: event.delta })
        } else if (event.type === 'response.output_item.added' && event.item?.type === 'function_call') {
          calls.set(event.item.id, { callId: event.item.call_id, name: event.item.name })
        } else if (event.type === 'response.function_call_arguments.done') {
          const call = calls.get(event.item_id)
          if (call) call.args = event.arguments
        } else if (event.type === 'response.completed') {
          completedId = event.response?.id
        } else if (event.type === 'response.failed' || event.type === 'error') {
          console.error('[ask] provider error:', event.response?.error ?? event.message ?? event)
          return fail('The AI provider reported an error')
        }
      }
      clearTimeout(timer)
      if (!completedId) return fail('The AI response ended unexpectedly')
      if (!calls.size) return emit('done', {})
      if (round === maxRounds - 1) return fail('I could not finish this answer within the tool-call limit. Please narrow the question and try again.')

      input = await Promise.all([...calls.values()].map(async (call) => {
        let args: Record<string, unknown> = {}
        let error: string | undefined // sent to the model
        let browserError: string | undefined // run_sql keeps its database text; other tool failures stay in the server log
        let result: AskToolResult = { rows: [], truncated: false }
        let parsed: unknown
        try { parsed = JSON.parse(call.args || '{}') } catch { /* reported below */ }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          error = browserError = 'Tool arguments were not valid JSON'
        } else {
          args = parsed as Record<string, unknown>
          try {
            result = await runTool(call.name, args)
          } catch (cause) {
            error = cause instanceof Error ? cause.message : 'Tool failed'
            browserError = call.name === 'run_sql' ? error : 'Tool failed'
            if (call.name !== 'run_sql') console.error(`[ask] ${call.name} failed:`, cause)
          }
        }
        emit('tool', { name: call.name, args, rows: result.rows.length, truncated: result.truncated, ...(result.items?.length ? { items: result.items.slice(0, 50) } : {}), ...(browserError ? { error: browserError } : {}) })
        return { type: 'function_call_output', call_id: call.callId, output: JSON.stringify(error ? { error } : { rows: result.rows, truncated: result.truncated }) }
      }))
      previous = completedId
    }
  } catch (cause) {
    if (signal?.aborted) return
    if (!idledOut) console.error('[ask] request failed:', cause)
    fail(idledOut ? 'The AI provider stopped responding' : 'AI request failed')
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}
