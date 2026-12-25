import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, mock, test } from 'node:test'
import { askInstructions, streamAsk } from '../server/utils/ai.ts'

const config = { key: 'sk-secret', model: 'm1', baseUrl: 'https://ai.test/v1', reasoningEffort: 'low' }
const sse = events => events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')
const streamOf = (chunks, { hang = false } = {}) => new Response(new ReadableStream({
  async start(controller) {
    for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk))
    if (!hang) controller.close()
  }
}))
const textRound = (deltas, id = 'resp_text') => [
  ...deltas.map(delta => ({ type: 'response.output_text.delta', delta })),
  { type: 'response.completed', response: { id } }
]
const callRound = (calls, id) => [
  ...calls.flatMap(({ id: itemId, callId, name, args }) => [
    { type: 'response.output_item.added', item: { type: 'function_call', id: itemId, call_id: callId, name } },
    { type: 'response.function_call_arguments.delta', item_id: itemId, delta: args },
    { type: 'response.function_call_arguments.done', item_id: itemId, arguments: args }
  ]),
  { type: 'response.completed', response: { id } }
]
const stub = (...bodies) => mock.method(globalThis, 'fetch', async () => {
  const next = bodies.shift()
  return typeof next === 'function' ? next() : new Response(next.body, { status: next.status })
})
const run = async (overrides = {}) => {
  const events = []
  await streamAsk(config, {
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ type: 'function', name: 'search_items', description: 'd', parameters: {}, strict: true }],
    runTool: async () => ({ rows: [{ a: 1 }, { a: 2 }], truncated: false }),
    emit: (event, data) => events.push([event, data]),
    ...overrides
  })
  return events
}
const bodyOf = (fetchMock, call) => JSON.parse(fetchMock.mock.calls[call].arguments[1].body)

let logged
beforeEach(() => { logged = mock.method(console, 'error', () => {}) })
afterEach(() => mock.restoreAll())

describe('streamAsk', () => {
  test('streams text deltas split across network chunks and finishes with done', async () => {
    const wire = sse(textRound(['Hel', 'lo']))
    const cut = [wire.slice(0, 40), wire.slice(40, 130), wire.slice(130)]
    const fetchMock = stub(() => streamOf(cut))
    assert.deepEqual(await run(), [['text', { delta: 'Hel' }], ['text', { delta: 'lo' }], ['done', {}]])
    const [url, init] = fetchMock.mock.calls[0].arguments
    assert.equal(url, 'https://ai.test/v1/responses')
    assert.equal(init.headers.Authorization, 'Bearer sk-secret')
    const body = bodyOf(fetchMock, 0)
    assert.deepEqual([body.model, body.stream, body.reasoning, 'previous_response_id' in body], ['m1', true, { effort: 'low' }, false])
    assert.deepEqual(body.input, [{ role: 'user', content: 'hi' }])
    assert.equal(body.tools[0].strict, true)
    assert.match(body.instructions, /grocery receipts/)
  })

  test('trims history to the last 20 messages and keeps only role and content', async () => {
    const fetchMock = stub(() => streamOf([sse(textRound(['x']))]))
    const messages = Array.from({ length: 30 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `m${i}`, extra: true }))
    await run({ messages })
    assert.deepEqual(bodyOf(fetchMock, 0).input.map(m => m.content), messages.slice(10).map(m => m.content))
    assert.ok(bodyOf(fetchMock, 0).input.every(m => !('extra' in m)))
  })

  test('runs parallel calls with args split across events, then continues with previous_response_id', async () => {
    const calls = []
    const fetchMock = stub(
      () => streamOf([sse(callRound([
        { id: 'i1', callId: 'c1', name: 'search_items', args: '{"query":"eggs"}' },
        { id: 'i2', callId: 'c2', name: 'search_items', args: '{"query":"milk"}' }
      ], 'resp_1'))]),
      () => streamOf([sse(textRound(['Done.'], 'resp_2'))])
    )
    const events = await run({ runTool: async (name, args) => { calls.push([name, args]); return { rows: [{ q: args.query }], truncated: args.query === 'milk' } } })
    assert.deepEqual(calls, [['search_items', { query: 'eggs' }], ['search_items', { query: 'milk' }]])
    assert.deepEqual(events.filter(([event]) => event === 'tool').map(([, data]) => data), [
      { name: 'search_items', args: { query: 'eggs' }, rows: 1, truncated: false },
      { name: 'search_items', args: { query: 'milk' }, rows: 1, truncated: true }
    ])
    assert.deepEqual(events.at(-1), ['done', {}])
    const second = bodyOf(fetchMock, 1)
    assert.equal(second.previous_response_id, 'resp_1')
    assert.deepEqual(second.input, [
      { type: 'function_call_output', call_id: 'c1', output: JSON.stringify({ rows: [{ q: 'eggs' }], truncated: false }) },
      { type: 'function_call_output', call_id: 'c2', output: JSON.stringify({ rows: [{ q: 'milk' }], truncated: true }) }
    ])
    assert.ok(second.instructions && second.tools.length)
  })

  test('forwards item names on the tool event (max 50) but not to the model', async () => {
    const fetchMock = stub(
      () => streamOf([sse(callRound([
        { id: 'i1', callId: 'c1', name: 'search_items', args: '{}' },
        { id: 'i2', callId: 'c2', name: 'search_items', args: '{}' },
        { id: 'i3', callId: 'c3', name: 'search_items', args: '{}' }
      ], 'r1'))]),
      () => streamOf([sse(textRound(['ok'], 'r2'))])
    )
    let n = 0
    const events = await run({
      runTool: async () => ++n === 1 ? { rows: [{ a: 1 }], truncated: false, items: ['Eggs', 'Milk'] }
        : n === 2 ? { rows: [], truncated: false, items: Array.from({ length: 60 }, (_, i) => `I${i}`) }
          : { rows: [], truncated: false, items: [] }
    })
    const tools = events.filter(([event]) => event === 'tool').map(([, data]) => data)
    assert.deepEqual(tools[0].items, ['Eggs', 'Milk'])
    assert.equal(tools[1].items.length, 50)
    assert.equal('items' in tools[2], false)
    const outputs = bodyOf(fetchMock, 1).input.map(item => JSON.parse(item.output))
    assert.deepEqual(outputs[0], { rows: [{ a: 1 }], truncated: false })
  })

  test('reports malformed or non-object arguments to the model without running the tool', async () => {
    for (const args of ['{"query":', '[1]', 'null']) {
      mock.restoreAll()
      const fetchMock = stub(
        () => streamOf([sse(callRound([{ id: 'i1', callId: 'c1', name: 'search_items', args }], 'r1'))]),
        () => streamOf([sse(textRound(['ok'], 'r2'))])
      )
      let ran = false
      const events = await run({ runTool: async () => { ran = true; return { rows: [], truncated: false } } })
      assert.equal(ran, false)
      assert.deepEqual(events[0], ['tool', { name: 'search_items', args: {}, rows: 0, truncated: false, error: 'Tool arguments were not valid JSON' }])
      assert.deepEqual(JSON.parse(bodyOf(fetchMock, 1).input[0].output), { error: 'Tool arguments were not valid JSON' })
      assert.deepEqual(events.at(-1), ['done', {}])
    }
  })

  test('treats a missing arguments event as empty arguments and reports thrown tool errors', async () => {
    const fetchMock = stub(
      () => streamOf([sse([
        { type: 'response.output_item.added', item: { type: 'function_call', id: 'i1', call_id: 'c1', name: 'run_sql' } },
        { type: 'response.function_call_arguments.done', item_id: 'unknown', arguments: '{}' },
        { type: 'response.completed', response: { id: 'r1' } }
      ])]),
      () => streamOf([sse(textRound(['ok'], 'r2'))])
    )
    const events = await run({ runTool: async () => { throw new Error('syntax error at or near "x"') } })
    assert.deepEqual(events[0], ['tool', { name: 'run_sql', args: {}, rows: 0, truncated: false, error: 'syntax error at or near "x"' }])
    assert.deepEqual(JSON.parse(bodyOf(fetchMock, 1).input[0].output), { error: 'syntax error at or near "x"' })
    assert.equal(logged.mock.callCount(), 0)
    mock.restoreAll()
    logged = mock.method(console, 'error', () => {})
    stub(
      () => streamOf([sse(callRound([{ id: 'i1', callId: 'c1', name: 'x', args: '{}' }], 'r1'))]),
      () => streamOf([sse(textRound(['ok'], 'r2'))])
    )
    const generic = await run({ runTool: async () => { throw 'boom' } })
    assert.equal(generic[0][1].error, 'Tool failed')
    assert.equal(logged.mock.callCount(), 1)
  })

  test('keeps non-run_sql tool failure detail for the model and the server log, not the browser', async () => {
    const fetchMock = stub(
      () => streamOf([sse(callRound([{ id: 'i1', callId: 'c1', name: 'price_history', args: '{}' }], 'r1'))]),
      () => streamOf([sse(textRound(['ok'], 'r2'))])
    )
    const events = await run({ runTool: async () => { throw new Error('connection to 10.0.0.5 refused') } })
    assert.equal(events[0][1].error, 'Tool failed')
    assert.deepEqual(JSON.parse(bodyOf(fetchMock, 1).input[0].output), { error: 'connection to 10.0.0.5 refused' })
    assert.match(String(logged.mock.calls[0].arguments[0]), /price_history failed/)
    assert.match(String(logged.mock.calls[0].arguments[1]), /10\.0\.0\.5/)
  })

  test('stops after six rounds with an error', async () => {
    const round = () => streamOf([sse(callRound([{ id: 'i', callId: 'c', name: 'search_items', args: '{}' }], 'r'))])
    const fetchMock = stub(round, round, round, round, round, round, round)
    const events = await run()
    assert.equal(fetchMock.mock.callCount(), 6)
    assert.deepEqual(events.at(-1), ['error', { message: 'I could not finish this answer within the tool-call limit. Please narrow the question and try again.' }])
    assert.equal(events.filter(([event]) => event === 'tool').length, 5)
  })

  test('surfaces response.failed, error events, and non-2xx responses', async () => {
    stub(() => streamOf([sse([{ type: 'response.failed', response: { error: { message: 'quota exceeded' } } }])]))
    assert.deepEqual(await run(), [['error', { message: 'The AI provider reported an error' }]])
    assert.match(JSON.stringify(logged.mock.calls[0].arguments), /quota exceeded/)
    mock.restoreAll()
    logged = mock.method(console, 'error', () => {})
    stub(() => streamOf([sse([{ type: 'error', message: 'bad things' }])]))
    assert.deepEqual(await run(), [['error', { message: 'The AI provider reported an error' }]])
    assert.match(JSON.stringify(logged.mock.calls[0].arguments), /bad things/)
    mock.restoreAll()
    logged = mock.method(console, 'error', () => {})
    stub(() => streamOf([sse([{ type: 'response.failed', response: {} }])]))
    assert.deepEqual(await run(), [['error', { message: 'The AI provider reported an error' }]])
    mock.restoreAll()
    stub({ body: 'nope', status: 429 })
    assert.deepEqual(await run(), [['error', { message: 'AI request failed (429)' }]])
  })

  test('errors when the stream ends without completing, and ignores junk events', async () => {
    stub(() => streamOf(['data: not json\n\ndata: [DONE]\n\n: comment\n\n', sse([{ type: 'response.output_text.delta', delta: 'partial' }])]))
    assert.deepEqual(await run(), [['text', { delta: 'partial' }], ['error', { message: 'The AI response ended unexpectedly' }]])
  })

  test('reports a thrown fetch error and non-Error rejections', async () => {
    mock.method(globalThis, 'fetch', async () => { throw new TypeError('fetch failed') })
    assert.deepEqual(await run(), [['error', { message: 'AI request failed' }]])
    assert.match(String(logged.mock.calls[0].arguments[1]), /fetch failed/)
    mock.restoreAll()
    mock.method(console, 'error', () => {})
    mock.method(globalThis, 'fetch', async () => { throw 'weird' })
    assert.deepEqual(await run(), [['error', { message: 'AI request failed' }]])
  })

  test('cuts off a stalled provider after the idle timeout', async () => {
    mock.method(globalThis, 'fetch', async (_url, init) => new Response(new ReadableStream({
      start(stream) {
        stream.enqueue(new TextEncoder().encode(sse([{ type: 'response.output_text.delta', delta: 'a' }])))
        init.signal.addEventListener('abort', () => stream.error(new DOMException('aborted', 'AbortError')))
      }
    })))
    const events = await run({ idleMs: 30 })
    assert.deepEqual(events, [['text', { delta: 'a' }], ['error', { message: 'The AI provider stopped responding' }]])
  })

  test('stops silently when the client aborts, before or during the stream', async () => {
    const controller = new AbortController()
    mock.method(globalThis, 'fetch', async (_url, init) => new Response(new ReadableStream({
      start(stream) {
        stream.enqueue(new TextEncoder().encode(sse([{ type: 'response.output_text.delta', delta: 'a' }])))
        init.signal.addEventListener('abort', () => stream.error(new DOMException('aborted', 'AbortError')))
        setTimeout(() => controller.abort(), 10)
      }
    })))
    assert.deepEqual(await run({ signal: controller.signal }), [['text', { delta: 'a' }]])
    mock.restoreAll()
    mock.method(globalThis, 'fetch', async (_url, init) => { init.signal.throwIfAborted(); return streamOf([]) })
    const aborted = new AbortController()
    aborted.abort()
    assert.deepEqual(await run({ signal: aborted.signal }), [])
  })
})

test('askInstructions only describes the views when SQL is enabled', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2031-02-03T12:00:00Z') })
  assert.doesNotMatch(askInstructions(false), /run_sql/)
  assert.match(askInstructions(true), /grocery_entry_details\(/)
  assert.match(askInstructions(false), /today is 2031-02-03\./)
  assert.match(askInstructions(false), /high-level tools first/)
  assert.match(askInstructions(false), /Batch independent item lookups.*queries/)
  assert.match(askInstructions(false), /without repeating searches/)
  assert.match(askInstructions(false), /For spending changes between two named months, use spending_comparison/)
})
