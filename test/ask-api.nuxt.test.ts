import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ aiSql: undefined as unknown }))
vi.mock('../server/utils/db', () => ({ db: () => ({}), aiDb: () => state.aiSql }))

const sse = (events: unknown[]) => events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('')

describe('/api/ask', () => {
  let post: (body: unknown) => Promise<Response>
  let get: () => Promise<Response>
  let setAiSqlReady: (value: boolean) => void

  beforeAll(async () => {
    const h3 = await import('h3')
    for (const name of ['defineEventHandler', 'createError', 'readBody', 'createEventStream'] as const) vi.stubGlobal(name, h3[name])
    ;({ setAiSqlReady } = await import('../server/utils/ai-database'))
    const app = h3.createApp()
    app.use('/api/ask', h3.eventHandler(async (event) => {
      const handler = (await import(h3.getMethod(event) === 'GET' ? '../server/api/ask.get' : '../server/api/ask.post')).default
      return handler(event)
    }))
    const web = h3.toWebHandler(app)
    post = body => web(new Request('http://localhost/api/ask', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }))
    get = () => web(new Request('http://localhost/api/ask'))
  })

  afterEach(() => {
    vi.restoreAllMocks()
    delete process.env.AI_API_KEY
    setAiSqlReady(false)
    state.aiSql = undefined
  })

  const user = (content = 'hello') => ({ messages: [{ role: 'user', content }] })

  it('GET reports whether Ask and the SQL tool are enabled', async () => {
    expect(await (await get()).json()).toEqual({ enabled: false, sql: false })
    process.env.AI_API_KEY = 'k'
    expect(await (await get()).json()).toEqual({ enabled: true, sql: false })
    setAiSqlReady(true)
    expect(await (await get()).json()).toEqual({ enabled: true, sql: true })
    delete process.env.AI_API_KEY
    expect(await (await get()).json()).toEqual({ enabled: false, sql: false })
  })

  it('POST is 404 when AI is not configured', async () => {
    expect((await post(user())).status).toBe(404)
  })

  it('POST validates the conversation', async () => {
    process.env.AI_API_KEY = 'k'
    const bad: unknown[] = [
      undefined, {}, { messages: 'hi' }, { messages: [] },
      { messages: Array.from({ length: 51 }, () => ({ role: 'user', content: 'x' })) },
      { messages: [{ role: 'system', content: 'x' }] },
      { messages: [{ role: 'user', content: 5 }] },
      { messages: [null] },
      user('x'.repeat(4001)),
      { messages: [{ role: 'user', content: 'x' }, { role: 'assistant', content: 'y' }] }
    ]
    for (const body of bad) expect((await post(body)).status, JSON.stringify(body)?.slice(0, 80)).toBe(400)
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(sse([{ type: 'response.completed', response: { id: 'r' } }])))
    expect((await post({ messages: Array.from({ length: 49 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: 'x'.repeat(4000) })).concat([{ role: 'user', content: 'ok' }]).slice(-50) })).status).toBe(200)
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('POST streams text, tool, and done events and offers run_sql only when ready', async () => {
    process.env.AI_API_KEY = 'k'
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const bodies: any[] = []
    const rounds = [
      sse([
        { type: 'response.output_item.added', item: { type: 'function_call', id: 'i1', call_id: 'c1', name: 'nope' } },
        { type: 'response.function_call_arguments.done', item_id: 'i1', arguments: '{}' },
        { type: 'response.completed', response: { id: 'r1' } }
      ]),
      sse([{ type: 'response.output_text.delta', delta: 'Hi' }, { type: 'response.completed', response: { id: 'r2' } }])
    ]
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)))
      return new Response(rounds.shift())
    })
    const response = await post(user())
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toMatch(/text\/event-stream/)
    const text = await response.text()
    const events = text.split('\n\n').filter(Boolean).map((block) => {
      const lines = Object.fromEntries(block.split('\n').map(line => [line.slice(0, line.indexOf(':')), line.slice(line.indexOf(':') + 1).trim()]))
      return [lines.event, JSON.parse(lines.data!)]
    })
    expect(events).toEqual([
      ['tool', { name: 'nope', args: {}, rows: 0, truncated: false, error: 'Tool failed' }],
      ['text', { delta: 'Hi' }],
      ['done', {}]
    ])
    expect(bodies[0].tools.map((tool: { name: string }) => tool.name)).not.toContain('run_sql')

    setAiSqlReady(true)
    state.aiSql = {}
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)))
      return new Response(sse([{ type: 'response.completed', response: { id: 'r3' } }]))
    })
    await (await post(user())).text()
    expect(bodies.at(-1).tools.map((tool: { name: string }) => tool.name)).toContain('run_sql')
    expect(bodies.at(-1).instructions).toMatch(/grocery_entry_details\(/)
  })

  it('POST reports provider failures as an error event', async () => {
    process.env.AI_API_KEY = 'k'
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('no', { status: 500 }))
    const text = await (await post(user())).text()
    expect(text).toContain('event: error')
    expect(text).toContain('AI request failed (500)')
  })
})
