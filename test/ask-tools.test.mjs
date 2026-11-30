import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { askToolDefs, itemNames, runAskTool, runSql } from '../server/utils/ask-tools.ts'

// A fake tagged-template client that records queries and answers with canned rows.
const fakeSql = (rows = []) => {
  const calls = []
  const sql = async (strings, ...values) => { calls.push({ text: strings.join('?'), values }); return typeof rows === 'function' ? rows(calls.length) : rows }
  return { sql, calls }
}
const many = n => Array.from({ length: n }, (_, i) => ({ i }))

describe('askToolDefs', () => {
  test('are strict function tools with every property required', () => {
    const defs = askToolDefs(false)
    assert.deepEqual(defs.map(def => def.name), ['search_items', 'price_history', 'price_anomalies', 'store_price_gaps', 'spending_changes', 'spending_comparison'])
    for (const def of defs) {
      assert.equal(def.type, 'function')
      assert.equal(def.strict, true)
      assert.equal(def.parameters.additionalProperties, false)
      assert.deepEqual(def.parameters.required, Object.keys(def.parameters.properties))
    }
  })
  test('run_sql only when enabled', () => {
    assert.equal(askToolDefs(true).at(-1).name, 'run_sql')
  })
})

describe('runAskTool dispatch and validation', () => {
  test('rejects unknown tools, including prototype names, and run_sql without a SQL client', async () => {
    const { sql } = fakeSql()
    await assert.rejects(runAskTool(sql, undefined, 'nope', {}), /Unknown tool nope/)
    await assert.rejects(runAskTool(sql, undefined, 'toString', {}), /Unknown tool/)
    await assert.rejects(runAskTool(sql, undefined, 'run_sql', { query: 'select 1' }), /Unknown tool run_sql/)
  })
  test('validates arguments before querying', async () => {
    const { sql, calls } = fakeSql()
    await assert.rejects(runAskTool(sql, undefined, 'search_items', { query: '  ' }), /query must be a non-empty string/)
    await assert.rejects(runAskTool(sql, undefined, 'search_items', {}), /query must be/)
    await assert.rejects(runAskTool(sql, undefined, 'price_anomalies', { start: '2026-02-30', end: null }), /start must be a YYYY-MM-DD/)
    await assert.rejects(runAskTool(sql, undefined, 'price_anomalies', { start: 'yesterday', end: null }), /start must be/)
    await assert.rejects(runAskTool(sql, undefined, 'price_anomalies', { start: null, end: 5 }), /end must be/)
    await assert.rejects(runAskTool(sql, undefined, 'price_anomalies', { start: null, end: null, threshold_pct: -1 }), /threshold_pct must be a non-negative/)
    await assert.rejects(runAskTool(sql, undefined, 'store_price_gaps', { start: null, end: null, min_purchases: 'x' }), /min_purchases/)
    await assert.rejects(runAskTool(sql, undefined, 'search_items', { query: null, queries: null }), /provide either/)
    await assert.rejects(runAskTool(sql, undefined, 'search_items', { query: 'x', queries: ['y'] }), /provide either/)
    await assert.rejects(runAskTool(sql, undefined, 'search_items', { queries: [] }), /1 to 10/)
    await assert.rejects(runAskTool(sql, undefined, 'search_items', { queries: Array(11).fill('x') }), /1 to 10/)
    await assert.rejects(runAskTool(sql, undefined, 'search_items', { queries: ['x', '  '] }), /queries\[1\]/)
    assert.equal(calls.length, 0)
  })
})

describe('tools with a fake client', () => {
  test('search_items rounds money and caps rows at 200', async () => {
    const { sql, calls } = fakeSql([{ value: 'Eggs', price: '4.499', costPerUnit: '0.123456' }, ...many(250)])
    const result = await runAskTool(sql, undefined, 'search_items', { query: ' eggs ' })
    assert.equal(result.rows.length, 200)
    assert.equal(result.truncated, true)
    assert.deepEqual(result.rows[0], { value: 'Eggs', price: 4.5, costPerUnit: 0.1235 })
    assert.ok(calls[0].values.includes('%eggs%'))
    assert.ok(calls[0].values.includes(201))
  })
  test('search_items keeps null prices and reports not truncated at exactly 200', async () => {
    const { sql } = fakeSql([{ value: 'x', price: null, costPerUnit: null }, ...many(199)])
    const result = await runAskTool(sql, undefined, 'search_items', { query: 'x' })
    assert.equal(result.truncated, false)
    assert.deepEqual([result.rows[0].price, result.rows[0].costPerUnit], [null, null])
  })
  test('search_items batches independent queries, tags results and caps the combined rows', async () => {
    const { sql, calls } = fakeSql(call => [{ value: `Item ${call}`, price: '2.50', costPerUnit: null }])
    const result = await runAskTool(sql, undefined, 'search_items', { queries: [' eggs ', 'milk'] })
    assert.deepEqual(calls.map(call => call.values[0]), ['eggs', 'milk'])
    assert.deepEqual(result.rows, [
      { query: 'eggs', value: 'Item 1', price: 2.5, costPerUnit: null },
      { query: 'milk', value: 'Item 2', price: 2.5, costPerUnit: null }
    ])
    assert.equal(result.truncated, false)
    assert.deepEqual(result.items, ['Item 1', 'Item 2'])
  })
  test('search_items accepts the 10-query limit and caps combined results at 200', async () => {
    const { sql, calls } = fakeSql(() => many(21).map(({ i }) => ({ value: `Item ${i}`, price: null, costPerUnit: null })))
    const result = await runAskTool(sql, undefined, 'search_items', { queries: Array.from({ length: 10 }, (_, i) => `q${i}`) })
    assert.equal(calls.length, 10)
    assert.equal(result.rows.length, 200)
    assert.equal(result.truncated, true)
    assert.deepEqual([...new Set(result.rows.map(row => row.query))], Array.from({ length: 10 }, (_, i) => `q${i}`))
  })
  test('price_history makes the end date inclusive and rounds unit prices', async () => {
    const { sql, calls } = fakeSql([
      { key: 'eggs', price: '3.00', size: '12', unit: 'ea', costPerUnit: '0.25', saleItem: false },
      { key: 'eggs', price: '2.00', size: '12', unit: 'ea', costPerUnit: '0.1666666', saleItem: true }
    ])
    const result = await runAskTool(sql, undefined, 'price_history', { item: 'Eggs', start: '2026-01-01', end: '2026-01-31' })
    assert.deepEqual(result.rows, [{ purchase: 1, unitPrice: 0.25, sale: false }, { purchase: 2, unitPrice: 0.1667, sale: true }])
    assert.deepEqual(calls[0].values, [['eggs'], '2026-01-01', '2026-01-01', '2026-02-01', '2026-02-01'])
    const empty = await runAskTool(fakeSql([]).sql, undefined, 'price_history', { item: 'Nothing', start: null, end: null })
    assert.deepEqual([empty.rows, empty.truncated, empty.items], [[], false, []])
  })
  test('price_anomalies defaults the threshold to 25 and formats rows', async () => {
    const { sql, calls } = fakeSql([{ item: 'Eggs', store: 'A', date: new Date('2026-03-04T00:00:00Z'), paid: '6.004', paidUnitPrice: '0.5', medianUnitPrice: '0.25', pctOver: '100.0' }, { item: 'Milk', store: 'B', date: '2026-03-05', paid: '3', paidUnitPrice: '1', medianUnitPrice: '0.7', pctOver: '42.9' }])
    const result = await runAskTool(sql, undefined, 'price_anomalies', { start: '2026-03-01', end: '2026-03-31', threshold_pct: null })
    assert.deepEqual(result.rows[0], { item: 'Eggs', store: 'A', date: '2026-03-04', paid: 6, paidUnitPrice: 0.5, medianUnitPrice: 0.25, pctOver: 100 })
    assert.equal(result.rows[1].date, '2026-03-05')
    assert.deepEqual(calls[0].values.slice(0, 4), ['2026-03-01', '2026-03-01', '2026-04-01', '2026-04-01'])
    assert.equal(calls[0].values[4], 25)
    assert.match(calls[0].text, /sale_item/)
    await runAskTool(sql, undefined, 'price_anomalies', { start: null, end: null, threshold_pct: 10 })
    assert.equal(calls[1].values[4], 10)
  })
  test('store_price_gaps defaults min_purchases to 2 and rounds savings', async () => {
    const { sql, calls } = fakeSql([{ item: 'Eggs', unit: 'EA', cheapestStore: 'A', cheapestMedianUnitPrice: '0.123456', purchasesElsewhere: 2, potentialSavings: '3.456' }])
    const result = await runAskTool(sql, undefined, 'store_price_gaps', { start: null, end: null, min_purchases: null })
    assert.deepEqual(result.rows[0], { item: 'Eggs', unit: 'EA', cheapestStore: 'A', cheapestMedianUnitPrice: 0.1235, purchasesElsewhere: 2, potentialSavings: 3.46 })
    assert.ok(calls[0].values.includes(2))
    await runAskTool(sql, undefined, 'store_price_gaps', { start: null, end: null, min_purchases: 4 })
    assert.ok(calls[1].values.includes(4))
  })
  test('spending_changes bundles the period payload into one row', async () => {
    const { sql, calls } = fakeSql((n) => n === 1
      ? [{ month: '2026-01-01', totalSpent: '10' }, { month: '2026-02-01', totalSpent: '30' }]
      : [
          { purchasedOn: '2026-01-05', item: 'Eggs', size: null, unit: null, price: '10', costPerUnit: null, saleItem: false, category: null },
          { purchasedOn: '2026-02-05', item: 'Eggs', size: null, unit: null, price: '30', costPerUnit: null, saleItem: false, category: null }
        ])
    const result = await runAskTool(sql, undefined, 'spending_changes', { period: 'all' })
    assert.equal(result.rows.length, 1)
    assert.deepEqual(result.rows[0].monthlyTotals, [{ month: '2026-01', total: 10 }, { month: '2026-02', total: 30 }])
    assert.deepEqual(result.rows[0].itemChanges.map(change => change.item), ['Eggs'])
    assert.equal(calls.length, 2)
  })
  test('spending_comparison returns the largest item deltas for the named months', async () => {
    const { sql, calls } = fakeSql([
      { item: 'Eggs', month: '2026-03', total: '12.50', purchases: 2 },
      { item: 'Eggs', month: '2026-04', total: '4.25', purchases: 1 },
      { item: 'Milk', month: '2026-03', total: '3.00', purchases: 1 },
      { item: 'Bread', month: '2026-04', total: '5.00', purchases: 1 }
    ])
    const result = await runAskTool(sql, undefined, 'spending_comparison', { from_month: '2026-03', to_month: '2026-04' })
    assert.deepEqual(result.rows, [
      { item: 'Eggs', before: 12.5, after: 4.25, purchasesBefore: 2, purchasesAfter: 1, change: -8.25 },
      { item: 'Bread', before: 0, after: 5, purchasesBefore: 0, purchasesAfter: 1, change: 5 },
      { item: 'Milk', before: 3, after: 0, purchasesBefore: 1, purchasesAfter: 0, change: -3 }
    ])
    assert.deepEqual(calls[0].values, ['2026-03-01', '2026-03-01', '2026-04-01', '2026-04-01'])
    assert.match(calls[0].text, /NOT non_grocery/)
    assert.match(calls[0].text, /GROUP BY lower\(item\)/)
  })
  test('spending_comparison caps changed items at 200', async () => {
    const rows = many(201).map(({ i }) => ({ item: `Item ${i}`, month: '2026-03', total: '1', purchases: 1 }))
    const result = await runAskTool(fakeSql(rows).sql, undefined, 'spending_comparison', { from_month: '2026-03', to_month: '2026-04' })
    assert.equal(result.rows.length, 200)
    assert.equal(result.truncated, true)
  })
  test('spending_comparison rejects invalid or reversed months before querying', async () => {
    const { sql, calls } = fakeSql()
    await assert.rejects(runAskTool(sql, undefined, 'spending_comparison', { from_month: '2026-13', to_month: '2027-01' }), /from_month must be YYYY-MM/)
    await assert.rejects(runAskTool(sql, undefined, 'spending_comparison', { from_month: '2026-04', to_month: '2026-03' }), /to_month must be after from_month/)
    assert.equal(calls.length, 0)
  })
})

describe('runSql', () => {
  const fakeAi = (rows, record = {}) => ({
    begin: async (mode, callback) => {
      record.mode = mode
      const tx = async (strings) => { (record.set ??= []).push(strings.join('')) }
      tx.unsafe = async (text, params) => { record.query = text; record.params = params; return rows }
      return callback(tx)
    }
  })
  test('wraps the query in a read-only transaction with a timeout, a limit, and no trailing semicolon', async () => {
    const record = {}
    const result = await runSql(fakeAi([{ n: 1 }], record), '  SELECT 1 AS n ;  ')
    assert.deepEqual(result, { rows: [{ n: 1 }], truncated: false })
    assert.equal(record.mode, 'read only')
    assert.deepEqual(record.set, ["SET LOCAL statement_timeout = '5s'"])
    assert.equal(record.query, 'SELECT * FROM (SELECT 1 AS n\n) q LIMIT 201')
    assert.deepEqual(record.params, [])
  })
  test('201 rows means truncated', async () => {
    const result = await runSql(fakeAi(many(201)), 'select 1')
    assert.equal(result.rows.length, 200)
    assert.equal(result.truncated, true)
  })
  test('runAskTool routes run_sql to the limited client', async () => {
    const result = await runAskTool(fakeSql().sql, fakeAi([{ n: 2 }]), 'run_sql', { query: 'select 2 as n' })
    assert.deepEqual(result.rows, [{ n: 2 }])
    await assert.rejects(runAskTool(fakeSql().sql, fakeAi([]), 'run_sql', {}), /query must be/)
  })
})

describe('itemNames', () => {
  test('collects distinct names per tool shape, skipping blanks and non-strings', () => {
    assert.deepEqual(itemNames('search_items', {}, [{ value: 'Eggs' }, { value: 'Eggs' }, { value: ' ' }, { value: 3 }, { item: 'ignored' }]), ['Eggs'])
    assert.deepEqual(itemNames('price_anomalies', {}, [{ item: 'Milk' }, { item: 'Eggs' }, { item: 'Milk' }]), ['Milk', 'Eggs'])
    assert.deepEqual(itemNames('price_history', { item: 'Free Range Eggs' }, [{ purchase: 1 }]), ['Free Range Eggs'])
    assert.deepEqual(itemNames('price_history', { item: 'Eggs' }, []), [])
    assert.deepEqual(itemNames('spending_changes', {}, [{ itemChanges: [{ item: 'Coffee' }, { item: 'Eggs' }, null] }, { itemChanges: 'x' }]), ['Coffee', 'Eggs'])
    assert.deepEqual(itemNames('run_sql', {}, [{ item: 'Rice', n: 1 }, { n: 2 }]), ['Rice'])
    assert.deepEqual(itemNames('run_sql', {}, []), [])
  })
  test('caps at 50', () => {
    assert.equal(itemNames('price_anomalies', {}, many(80).map(row => ({ item: `Item ${row.i}` }))).length, 50)
  })
  test('runAskTool attaches items and keeps them out of the rows', async () => {
    const result = await runAskTool(fakeSql([{ value: 'Eggs', price: '4' }]).sql, undefined, 'search_items', { query: 'eg' })
    assert.deepEqual(result.items, ['Eggs'])
    assert.equal('items' in result.rows[0], false)
  })
})
