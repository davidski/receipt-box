import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, mock, test } from 'node:test'
import { aiConfig, clearSummaryCache, itemChanges, spendingPayload, suggestItemCategory, summarizeSpending } from '../server/utils/ai.ts'
import { buildMonthlySpend, monthlySpendRows, observations, parsePeriod, reportRows, reportingPeriod } from '../server/utils/highlight-spend.ts'

const config = { key: 'sk-secret', model: 'm1', baseUrl: 'https://ai.test/v1' }
const payload = { period: 'all', periodLabel: 'All time', reportingStart: '2026-01-01', reportingEnd: '2026-03-01', monthlyTotals: [], recentChanges: [] }
const reply = (text, status = 200) => new Response(JSON.stringify({ output_text: text }), { status })
const stubFetch = impl => mock.method(globalThis, 'fetch', impl)

beforeEach(clearSummaryCache)
afterEach(() => mock.restoreAll())

describe('aiConfig', () => {
  test('is disabled without a key', () => {
    assert.equal(aiConfig({}), null)
    assert.equal(aiConfig({ AI_API_KEY: '  ' }), null)
  })
  test('applies defaults and trims', () => {
    assert.deepEqual(aiConfig({ AI_API_KEY: ' k ' }), { key: 'k', model: 'gpt-6-luna', baseUrl: 'https://api.openai.com/v1', reasoningEffort: 'none' })
    assert.deepEqual(aiConfig({ AI_API_KEY: 'k', AI_MODEL: ' x ', AI_BASE_URL: 'http://h/v1//' }), { key: 'k', model: 'x', baseUrl: 'http://h/v1', reasoningEffort: 'none' })
    assert.equal(aiConfig({ AI_API_KEY: 'k', AI_REASONING_EFFORT: ' low ' }).reasoningEffort, 'low')
    assert.equal(aiConfig({ AI_API_KEY: 'k', AI_REASONING_EFFORT: '' }).reasoningEffort, null)
  })
})

describe('parsePeriod and helpers', () => {
  const today = new Date('2026-05-17T12:00:00Z')
  test('parses periods', () => {
    assert.deepEqual(parsePeriod('current-month', today), { key: 'current-month', startDate: '2026-05-01', endDate: '2026-06-01' })
    assert.deepEqual(parsePeriod('12m', today), { key: '12m', startDate: '2025-05-01', endDate: '2026-05-01' })
    assert.deepEqual(parsePeriod('2025'), { key: '2025', startDate: '2025-01-01', endDate: '2026-01-01' })
    for (const bad of ['all', '1899', '9999', 'nope']) assert.deepEqual(parsePeriod(bad), { key: 'all', startDate: null, endDate: null })
  })
  test('reportingPeriod is inclusive', () => {
    assert.equal(reportingPeriod(null, null), null)
    assert.deepEqual(reportingPeriod('2025-01-01', '2026-01-01'), { startDate: '2025-01-01', endDate: '2025-12-31' })
  })
  test('buildMonthlySpend zero-fills', () => {
    const rows = [{ month: '2026-01-01', totalSpent: '10.5' }, { month: new Date('2026-03-01T00:00:00Z'), totalSpent: '4' }]
    assert.deepEqual(buildMonthlySpend(rows, null, null), [
      { month: '2026-01-01', totalSpent: 10.5 }, { month: '2026-02-01', totalSpent: 0 }, { month: '2026-03-01', totalSpent: 4 }
    ])
    assert.equal(buildMonthlySpend([], null, null).length, 0)
    assert.equal(buildMonthlySpend([], '2026-01-01', '2026-04-01').length, 3)
  })
  test('observations converts rows', () => {
    const [row] = observations([{ purchasedOn: new Date('2026-02-03T00:00:00Z'), item: 'Eggs', size: '12', unit: 'ct', price: '4.5', costPerUnit: null, saleItem: false, category: null }])
    assert.deepEqual(row, { purchasedOn: '2026-02-03', item: 'Eggs', size: 12, unit: 'ct', price: 4.5, costPerUnit: null, saleItem: false, category: null })
    assert.equal(observations([{ purchasedOn: '2026-02-03', item: 'x', size: null, unit: null, price: '1', costPerUnit: '0.5', saleItem: true, category: null }])[0].costPerUnit, 0.5)
  })
})

describe('period queries', () => {
  test('bind the period bounds into both queries', async () => {
    const calls = []
    const sql = async (strings, ...values) => { calls.push({ text: strings.join('?'), values }); return ['row'] }
    assert.deepEqual(await monthlySpendRows(sql, '2025-01-01', '2026-01-01'), ['row'])
    assert.deepEqual(await reportRows(sql, null, null), ['row'])
    assert.deepEqual(calls.map(call => call.values), [['2025-01-01', '2025-01-01', '2026-01-01', '2026-01-01'], [null, null, null, null]])
    assert.match(calls[0].text, /NOT non_grocery/)
    assert.match(calls[1].text, /NOT non_grocery/)
  })
})

describe('spendingPayload', () => {
  const today = new Date('2026-05-17T12:00:00Z')
  const monthly = Array.from({ length: 16 }, (_, i) => ({ month: `${2025 + Math.floor((2 + i) / 12)}-${String(((2 + i) % 12) + 1).padStart(2, '0')}-01`, totalSpent: 100.6 + i }))
  const changes = [1, 2, 3, 4].map(i => ({ month: `2026-0${i}-01`, totalSpent: 200.4 + i, change: i === 1 ? null : 10.6, priceEffect: 3.4, basketEffect: 7.2, matchedItems: 9 }))

  test('rounds, caps, and carries only aggregates', () => {
    const result = spendingPayload({ key: 'all', startDate: null, endDate: null }, monthly, [{ ...changes[0], item: 'Secret Eggs', store: 'Corner Mart' }, ...changes], today)
    assert.equal(result.monthlyTotals.length, 12)
    assert.equal(result.monthlyTotals.at(-1).month, '2026-05')
    assert.equal(result.monthlyTotals.at(-1).total, Math.round(100.6 + 14))
    assert.equal(result.recentChanges.length, 3)
    assert.deepEqual(result.recentChanges.at(-1), { month: '2026-04', totalSpent: 204, change: 11, priceEffect: 3, basketEffect: 7 })
    assert.equal(result.recentChanges[0].change, 11)
    assert.deepEqual([result.periodLabel, result.reportingStart, result.reportingEnd], ['All time', '2025-03-01', '2026-05-17'])
    assert.equal(spendingPayload({ key: 'all', startDate: null, endDate: null }, [{ month: '2026-02-01', totalSpent: 1 }], [], today).reportingEnd, '2026-02-28')
    assert.ok(!/Secret|Corner|matchedItems/.test(JSON.stringify(result)))
  })
  test('labels bounded periods and clamps to today', () => {
    const year = spendingPayload(parsePeriod('2026', today), [{ month: '2026-04-01', totalSpent: 1 }, { month: '2026-12-01', totalSpent: 0 }], [{ ...changes[0], change: null, priceEffect: null, basketEffect: null }], today)
    assert.equal(year.periodLabel, 'Calendar year 2026 so far (partial year)')
    assert.equal(year.reportingEnd, '2026-05-17')
    assert.deepEqual(year.monthlyTotals, [{ month: '2026-04', total: 1 }])
    assert.equal(year.recentChanges[0].change, null)
    assert.equal(spendingPayload(parsePeriod('2025', today), [], [], today).periodLabel, 'Calendar year 2025')
    assert.equal(spendingPayload(parsePeriod('2025', today), [], [], today).reportingEnd, '2025-12-31')
    assert.equal(spendingPayload(parsePeriod('12m', today), [], [], today).periodLabel, 'Last 12 complete months')
    assert.match(spendingPayload(parsePeriod('current-month', today), [], [], today).periodLabel, /partial month/)
    const empty = spendingPayload({ key: 'all', startDate: null, endDate: null }, [], [], today)
    assert.deepEqual([empty.reportingStart, empty.reportingEnd], [null, null])
  })
})

describe('itemChanges', () => {
  const row = (purchasedOn, item, price) => ({ purchasedOn, item, price, size: null, unit: null, costPerUnit: null, saleItem: false })
  const latest = [{ month: '2026-03', totalSpent: 0, change: 5, priceEffect: 0, basketEffect: 5 }]

  test('ranks the largest spend increases and decreases against the previous month', () => {
    const rows = [
      row('2026-02-10', 'Eggs', 4), row('2026-03-02', 'Eggs', 6), row('2026-03-20', 'Eggs', 6),
      row('2026-02-11', 'Coffee', 20), row('2026-03-12', 'Coffee', 5),
      row('2026-02-12', 'Milk', 3), row('2026-03-12', 'Milk', 3.2),
      row('2026-03-01', 'Salmon', 15), row('2026-02-01', 'Bread', 4),
      row('2026-01-05', 'Eggs', 99), row('2026-03-05', 'Steak', 30), row('2026-03-06', 'Cheese', 2), row('2026-02-06', 'Jam', 6), row('2026-02-07', 'Tea', 5)
    ]
    assert.deepEqual(itemChanges(rows, latest).map(entry => [entry.item, entry.before, entry.after]), [
      ['Steak', 0, 30], ['Salmon', 0, 15], ['Eggs', 4, 12],
      ['Coffee', 20, 5], ['Jam', 6, 0], ['Tea', 5, 0]
    ])
    assert.deepEqual(itemChanges(rows, latest).find(entry => entry.item === 'Eggs'), { item: 'Eggs', before: 4, after: 12, purchasesBefore: 1, purchasesAfter: 2 })
  })

  test('crosses a year boundary and caps long names', () => {
    const name = 'x'.repeat(60)
    const result = itemChanges([row('2025-12-31', name, 2), row('2026-01-01', name, 9)], [{ ...latest[0], month: '2026-01' }])
    assert.deepEqual(result, [{ item: 'x'.repeat(40), before: 2, after: 9, purchasesBefore: 1, purchasesAfter: 1 }])
  })

  test('returns nothing without a comparable month', () => {
    assert.deepEqual(itemChanges([row('2026-03-01', 'Eggs', 4)], []), [])
    assert.deepEqual(itemChanges([row('2026-03-01', 'Eggs', 4)], [{ ...latest[0], change: null }]), [])
  })
})

describe('summarizeSpending', () => {
  test('sends reasoning.effort when configured', async () => {
    const fetchMock = stubFetch(async () => reply('ok'))
    await summarizeSpending({ ...config, model: 'reasoning', reasoningEffort: 'none' }, payload)
    assert.deepEqual(JSON.parse(fetchMock.mock.calls[0].arguments[1].body).reasoning, { effort: 'none' })
  })

  test('posts a Responses API request and trims the text', async () => {
    const fetchMock = stubFetch(async () => reply('  Spending was steady.  '))
    assert.equal(await summarizeSpending(config, payload), 'Spending was steady.')
    const [url, init] = fetchMock.mock.calls[0].arguments
    assert.equal(url, 'https://ai.test/v1/responses')
    assert.equal(init.method, 'POST')
    assert.equal(init.headers.Authorization, 'Bearer sk-secret')
    assert.ok(init.signal instanceof AbortSignal)
    const body = JSON.parse(init.body)
    assert.equal(body.model, 'm1')
    assert.equal(body.max_output_tokens, 1000)
    assert.equal('reasoning' in body, false)
    assert.match(body.instructions, /No markdown/)
    assert.equal(body.input, JSON.stringify(payload))
    assert.ok(!init.body.includes('sk-secret'))
  })

  test('reads text from output[].content[] when output_text is absent', async () => {
    stubFetch(async () => new Response(JSON.stringify({ output: [{ type: 'reasoning' }, { content: [{ type: 'output_text', text: 'Hello ' }, { type: 'output_text', text: 'there. ' }] }] })))
    assert.equal(await summarizeSpending(config, payload), 'Hello there.')
  })

  test('caches by model and payload', async () => {
    const fetchMock = stubFetch(async () => reply('one'))
    await summarizeSpending(config, payload)
    assert.equal(await summarizeSpending(config, payload), 'one')
    assert.equal(fetchMock.mock.callCount(), 1)
    await summarizeSpending({ ...config, model: 'm2' }, payload)
    await summarizeSpending(config, { ...payload, period: '2025' })
    assert.equal(fetchMock.mock.callCount(), 3)
  })

  test('shares one in-flight request between identical callers', async () => {
    let release
    const fetchMock = stubFetch(() => new Promise((resolve) => { release = () => resolve(reply('shared')) }))
    const first = summarizeSpending(config, payload)
    const second = summarizeSpending(config, payload)
    release()
    assert.deepEqual(await Promise.all([first, second]), ['shared', 'shared'])
    assert.equal(fetchMock.mock.callCount(), 1)
  })

  test('evicts the least recently used entry beyond 100', async () => {
    const fetchMock = stubFetch(async () => reply('x'))
    const make = i => ({ ...payload, period: `p${i}` })
    for (let i = 0; i < 100; i++) await summarizeSpending(config, make(i))
    await summarizeSpending(config, make(0)) // refresh p0 so p1 is oldest
    await summarizeSpending(config, make(100)) // evicts p1
    assert.equal(fetchMock.mock.callCount(), 101)
    await summarizeSpending(config, make(0))
    assert.equal(fetchMock.mock.callCount(), 101)
    await summarizeSpending(config, make(1))
    assert.equal(fetchMock.mock.callCount(), 102)
  })

  test('returns null on failures and does not cache them', async () => {
    const failures = [
      async () => { throw new DOMException('timed out', 'TimeoutError') },
      async () => reply('nope', 500),
      async () => new Response('not json'),
      async () => new Response('null'),
      async () => new Response(JSON.stringify({ output: [] })),
      async () => reply(''),
      async () => reply('   '),
      async () => new Response(JSON.stringify({ output_text: 42 })),
      async () => new Response(JSON.stringify({ output: [{ content: [{ type: 'refusal', text: 'no' }, { type: 'output_text', text: 7 }] }] }))
    ]
    for (const failure of failures) {
      mock.restoreAll()
      stubFetch(failure)
      assert.equal(await summarizeSpending(config, payload), null)
    }
    mock.restoreAll()
    const fetchMock = stubFetch(async () => reply('recovered'))
    assert.equal(await summarizeSpending(config, payload), 'recovered')
    assert.equal(fetchMock.mock.callCount(), 1)
  })
})

describe('suggestItemCategory', () => {
  test('uses only provided examples and returns only a current category', async () => {
    const fetchMock = stubFetch(async () => reply('Produce'))
    const examples = [{ category: 'Produce', item: 'Apples' }, { category: 'Pantry', item: 'Rice' }]
    assert.equal(await suggestItemCategory(config, 'Pear', examples, ['Produce', 'Pantry']), 'Produce')
    assert.deepEqual(JSON.parse(JSON.parse(fetchMock.mock.calls[0].arguments[1].body).input), {
      item: 'Pear', categories: ['Produce', 'Pantry'], examples
    })

    mock.restoreAll()
    stubFetch(async () => reply('Meat'))
    assert.equal(await suggestItemCategory(config, 'Pear', examples, ['Produce', 'Pantry']), null)
  })

  test('throws on provider failure so it is not mistaken for no match', async () => {
    stubFetch(async () => reply('', 429))
    await assert.rejects(suggestItemCategory(config, 'Pear', [{ category: 'Produce', item: 'Apples' }], ['Produce']))
  })

  test('skips AI when no mapped examples exist', async () => {
    const fetchMock = stubFetch(async () => reply('Produce'))
    assert.equal(await suggestItemCategory(config, 'Pear', [], ['Produce']), null)
    assert.equal(fetchMock.mock.callCount(), 0)
  })
})
