import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as h3 from 'h3'

const mock = vi.hoisted(() => ({ spendRows: [] as unknown[], reportRows: [] as unknown[] }))
vi.mock('../server/utils/db', () => ({ db: () => ({}) }))
vi.mock('../server/utils/highlight-spend', async importOriginal => ({
  ...await importOriginal<typeof import('../server/utils/highlight-spend')>(),
  monthlySpendRows: async () => mock.spendRows,
  reportRows: async () => mock.reportRows
}))

// The handler relies on Nitro's auto-imports, which the Nuxt test environment does not apply to server/.
vi.stubGlobal('defineEventHandler', h3.defineEventHandler)
const { default: summary } = await import('../server/api/highlights/summary.get')
const { clearSummaryCache } = await import('../server/utils/ai')

const longItem = 'Organic whole milk, ultra-pasteurized half gallon'
const row = (purchasedOn: string, item: string, price: string) => ({
  purchasedOn, item, size: null, unit: null, price, costPerUnit: null, saleItem: false, category: 'Dairy'
})
const event = (query = '') => ({ node: { req: { url: `/api/highlights/summary${query}`, headers: {} }, res: {} }, context: {} }) as any

const fetchMock = vi.fn()
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status })

beforeEach(() => {
  clearSummaryCache()
  vi.stubGlobal('getQuery', h3.getQuery)
  mock.spendRows = [
    { month: '2025-10-01', totalSpent: '7.00' },
    { month: '2025-11-01', totalSpent: '9.00' }
  ]
  mock.reportRows = [
    row('2025-10-05', longItem, '4.00'),
    row('2025-10-12', 'Eggs', '3.00'),
    row('2025-11-05', longItem, '6.00'),
    row('2025-11-12', 'Eggs', '3.00')
  ]
  process.env.AI_API_KEY = 'test-key'
  process.env.AI_BASE_URL = 'http://ai.invalid/v1'
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
  delete process.env.AI_API_KEY
  delete process.env.AI_BASE_URL
})

describe('GET /api/highlights/summary', () => {
  it('reports disabled without querying or calling the provider when no API key is set', async () => {
    delete process.env.AI_API_KEY
    expect(await summary(event())).toEqual({ enabled: false })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('returns a null summary without calling the provider when the period has no rows', async () => {
    mock.reportRows = []
    expect(await summary(event('?period=2024'))).toEqual({ enabled: true, summary: null })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('returns the provider summary and sends aggregates plus capped item names', async () => {
    fetchMock.mockResolvedValue(reply(200, { choices: [{ message: { content: ' Milk rose $2. ' } }] }))

    expect(await summary(event())).toEqual({ enabled: true, summary: 'Milk rose $2.' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('http://ai.invalid/v1/chat/completions')
    const body = JSON.parse(init.body)
    const payload = JSON.parse(body.messages[1].content)
    expect(payload.monthlyTotals).toEqual([{ month: '2025-10', total: 7 }, { month: '2025-11', total: 9 }])
    expect(payload.itemChanges).toEqual([
      { item: longItem.slice(0, 40), before: 4, after: 6, purchasesBefore: 1, purchasesAfter: 1 }
    ])
    expect(init.body).not.toContain(longItem)
  })

  it('returns a null summary when the provider fails', async () => {
    fetchMock.mockResolvedValue(reply(500, { error: 'down' }))
    expect(await summary(event())).toEqual({ enabled: true, summary: null })
  })
})
