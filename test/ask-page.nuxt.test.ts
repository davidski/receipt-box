import { mountSuspended, registerEndpoint } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import AskPage from '../app/pages/ask.vue'
import { itemPath } from '../app/utils/item-path'

let askConfig: () => unknown
const mounted: Array<{ unmount: () => void }> = []
const store = new Map<string, string>()
const storage = {
  getItem: vi.fn((key: string) => store.get(key) ?? null),
  setItem: vi.fn((key: string, value: string) => { store.set(key, value) })
}
const encoder = new TextEncoder()
const realFetch = globalThis.fetch

type Posted = { body: { messages: Array<{ role: string, content: string }> }, signal: AbortSignal }
let posts: Posted[] = []
let respond: (posted: Posted) => Response | Promise<Response>

// An SSE response the test feeds by hand; it errors with AbortError when the request is aborted.
function liveStream(signal: AbortSignal) {
  let controller!: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>({ start: c => { controller = c } })
  signal.addEventListener('abort', () => controller.error(new DOMException('aborted', 'AbortError')))
  return {
    response: new Response(body, { headers: { 'content-type': 'text/event-stream' } }),
    send: (event: string, data: unknown) => controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)),
    raw: (text: string) => controller.enqueue(encoder.encode(text)),
    close: () => controller.close()
  }
}

beforeEach(() => {
  store.clear()
  posts = []
  askConfig = () => ({ enabled: true, sql: false })
  registerEndpoint('/api/ask', { method: 'GET', handler: () => askConfig() })
  vi.stubGlobal('sessionStorage', storage)
  vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === 'POST' && String(input).endsWith('/api/ask')) {
      const posted = { body: JSON.parse(String(init.body)), signal: init.signal! }
      posts.push(posted)
      return Promise.resolve(respond(posted))
    }
    return realFetch(input, init)
  }))
})

afterEach(() => {
  mounted.splice(0).forEach(wrapper => wrapper.unmount())
  vi.unstubAllGlobals()
})

async function mountAsk(attachTo?: HTMLElement) {
  const wrapper = await mountSuspended(AskPage, { attachTo })
  mounted.push(wrapper)
  await flushPromises()
  await vi.waitFor(() => expect(wrapper.text()).not.toBe(''))
  return wrapper
}

// The prompt's submit button doubles as Stop (while busy) and Retry (after an error).
const submitButton = (wrapper: Awaited<ReturnType<typeof mountAsk>>) => wrapper.get('form button')

async function ask(wrapper: Awaited<ReturnType<typeof mountAsk>>, text: string) {
  await wrapper.get('textarea').setValue(text)
  await wrapper.get('form').trigger('submit')
}

const sse = (...events: Array<[string, unknown]>) => new Response(events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(''))

describe('Ask page availability', () => {
  it('titles the page Ask your receipts, short enough to stay on one line on a phone', async () => {
    const wrapper = await mountAsk()
    expect(wrapper.get('h1').text()).toBe('Ask your receipts')
  })

  it('explains that Ask is unavailable and hides the prompt when AI is not enabled', async () => {
    askConfig = () => ({ enabled: false, sql: false })
    const wrapper = await mountAsk()
    await vi.waitFor(() => expect(wrapper.text()).toContain('Ask is not available'))
    expect(wrapper.find('textarea').exists()).toBe(false)
  })

  it('hides the prompt when the config request fails', async () => {
    askConfig = () => { throw createError({ statusCode: 401 }) }
    const wrapper = await mountAsk()
    await vi.waitFor(() => expect(wrapper.text()).toContain('Ask is not available'))
    expect(wrapper.find('textarea').exists()).toBe(false)
  })
})

describe('Ask page chat', () => {
  it('leaves focus alone when the composer mounts and accepts typing after focus', async () => {
    const wrapper = await mountAsk(document.body)
    const textarea = wrapper.get('textarea')
    expect(textarea.attributes('aria-label')).toBe('Ask about your receipts')
    expect(document.activeElement).not.toBe(textarea.element)

    textarea.element.focus()
    await textarea.setValue('What changed?')
    expect(document.activeElement).toBe(textarea.element)
    expect(textarea.element.value).toBe('What changed?')
    expect(posts).toHaveLength(0)
  })

  it('shows starter prompts and sends one as the first question', async () => {
    respond = () => sse(['text', { delta: 'Eggs rose.' }], ['done', {}])
    const wrapper = await mountAsk()
    const starters = wrapper.findAll('button').map(button => button.text())
    expect(starters.filter(Boolean)).toEqual([
      'Which groceries cost unusually more this year?',
      'Where am I overpaying compared with other stores?',
      'Why did my spending change last month?',
      'How have egg prices changed?',
      'How much did I spend each month this year?',
      'Which items did I spend the most on this month?'
    ])

    await wrapper.findAll('button').find(button => button.text() === 'How have egg prices changed?')!.trigger('click')
    await vi.waitFor(() => expect(wrapper.text()).toContain('Eggs rose.'))
    expect(posts).toHaveLength(1)
    expect(posts[0]!.body).toEqual({ messages: [{ role: 'user', content: 'How have egg prices changed?' }] })
    expect(wrapper.text()).not.toContain('Ask about your receipts and prices.')
  })

  it('anchors the starter prompts to the bottom of the empty state, directly above the composer', async () => {
    const wrapper = await mountAsk()
    const grid = wrapper.get('button').element.parentElement!
    const container = grid.parentElement!
    // mt-auto pushes the grid to the bottom of the flex column; layout itself is not computed under jsdom.
    expect(grid.classList).toContain('mt-auto')
    expect(container.lastElementChild).toBe(grid)
    expect(container.nextElementSibling?.contains(wrapper.get('textarea').element)).toBe(true)
  })

  it('renders streamed text incrementally and sends the whole conversation next turn', async () => {
    let live!: ReturnType<typeof liveStream>
    respond = ({ signal }) => { live = liveStream(signal); return live.response }
    const wrapper = await mountAsk()
    await ask(wrapper, 'What got pricier?')
    await vi.waitFor(() => expect(wrapper.text()).toContain('What got pricier?'))

    live.send('text', { delta: 'Milk ' })
    await vi.waitFor(() => expect(wrapper.text()).toContain('Milk'))
    expect(wrapper.text()).not.toContain('rose')
    // A delta split across network chunks only renders once its event is complete.
    live.raw('event: text\ndata: {"delta":"ro')
    await flushPromises()
    expect(wrapper.text()).not.toContain('ro ')
    live.raw('se."}\n\n')
    await vi.waitFor(() => expect(wrapper.text()).toContain('Milk rose.'))
    live.send('done', {})
    live.close()
    await vi.waitFor(() => expect(submitButton(wrapper).html()).toContain('arrow-up'))

    respond = () => sse(['text', { delta: 'Yes.' }], ['done', {}])
    await ask(wrapper, 'Really?')
    await vi.waitFor(() => expect(posts).toHaveLength(2))
    expect(posts[1]!.body.messages).toEqual([
      { role: 'user', content: 'What got pricier?' },
      { role: 'assistant', content: 'Milk rose.' },
      { role: 'user', content: 'Really?' }
    ])
    await vi.waitFor(() => expect(JSON.parse(store.get('receipt-box:ask')!)).toHaveLength(4))
  })

  it('shows a tool row with its row count and links item names from tool arguments', async () => {
    respond = () => sse(
      ['tool', { name: 'price_history', args: { item: 'Whole Milk', start: '2026-01-01', end: '2026-02-01' }, rows: 1, truncated: false }],
      ['tool', { name: 'store_price_gaps', args: {}, rows: 12, truncated: true }],
      ['tool', { name: 'price_anomalies', args: {}, rows: 0, truncated: false, error: 'boom' }],
      ['text', { delta: 'Whole milk is up.' }],
      ['done', {}]
    )
    const wrapper = await mountAsk()
    await ask(wrapper, 'Milk?')
    await vi.waitFor(() => expect(wrapper.text()).toContain('Whole milk is up.'))
    expect(wrapper.text()).toContain('Ran price_history')
    expect(wrapper.text()).toContain('1 row')
    expect(wrapper.text()).not.toContain('1 rows')
    expect(wrapper.text()).toMatch(/Ran store_price_gaps\s*12 rows \(truncated\)/)
    expect(wrapper.text()).toMatch(/Ran price_anomalies\s*failed/)
    const link = wrapper.find('a[href^="/items/"]')
    expect(link.text()).toBe('Whole milk')
    expect(link.attributes('href')).toBe(itemPath('Whole Milk'))
  })

  it('links item names from a tool event\'s items, and falls back to price_history args without them', async () => {
    respond = () => sse(
      ['tool', { name: 'price_anomalies', args: { start: null, end: null }, rows: 1, truncated: false, items: ['Free Range Eggs'] }],
      ['tool', { name: 'search_items', args: { query: 'x', item: 'Ignored Arg' }, rows: 0, truncated: false }],
      ['tool', { name: 'price_history', args: { item: 'Whole Milk' }, rows: 1, truncated: false }],
      ['text', { delta: 'Free range eggs and whole milk and ignored arg.' }],
      ['done', {}]
    )
    const wrapper = await mountAsk()
    await ask(wrapper, 'Which?')
    await vi.waitFor(() => expect(wrapper.text()).toContain('ignored arg.'))
    const links = wrapper.findAll('a[href^="/items/"]')
    expect(links.map(link => link.text())).toEqual(['Free range eggs', 'whole milk'])
    expect(links.map(link => link.attributes('href'))).toEqual([itemPath('Free Range Eggs'), itemPath('Whole Milk')])
  })

  it('an empty items list on a price_history event links nothing', async () => {
    respond = () => sse(
      ['tool', { name: 'price_history', args: { item: 'Whole Milk' }, rows: 0, truncated: false, items: [] }],
      ['text', { delta: 'Whole milk is unknown.' }],
      ['done', {}]
    )
    const wrapper = await mountAsk()
    await ask(wrapper, 'Milk?')
    await vi.waitFor(() => expect(wrapper.text()).toContain('unknown.'))
    expect(wrapper.find('a[href^="/items/"]').exists()).toBe(false)
  })

  it('shows the SQL of a run_sql row once expanded', async () => {
    respond = () => sse(['tool', { name: 'run_sql', args: { query: 'select 1 as one' }, rows: 1, truncated: false }], ['done', {}])
    const wrapper = await mountAsk()
    await ask(wrapper, 'sql?')
    await vi.waitFor(() => expect(wrapper.text()).toContain('Ran run_sql'))
    const trigger = wrapper.findAll('button').find(button => button.text().includes('Ran run_sql'))!
    await trigger.trigger('click')
    await vi.waitFor(() => expect(wrapper.find('pre').text()).toBe('select 1 as one'))
  })

  it('Stop aborts the request and keeps the partial reply', async () => {
    let live!: ReturnType<typeof liveStream>
    respond = ({ signal }) => { live = liveStream(signal); return live.response }
    const wrapper = await mountAsk()
    await ask(wrapper, 'Long one')
    live.send('text', { delta: 'Partial' })
    await vi.waitFor(() => expect(wrapper.text()).toContain('Partial'))

    await submitButton(wrapper).trigger('click')
    expect(posts[0]!.signal.aborted).toBe(true)
    await vi.waitFor(() => expect(wrapper.find('[role="alert"]').exists()).toBe(false))
    expect(wrapper.text()).toContain('Partial')
    await vi.waitFor(() => expect(JSON.parse(store.get('receipt-box:ask')!).at(-1).parts[0].text).toBe('Partial'))
  })

  it.each([
    ['an error event', () => sse(['text', { delta: 'Half' }], ['error', { message: 'Provider exploded' }]), 'Provider exploded'],
    ['a non-2xx response', () => new Response('nope', { status: 500 }), 'Request failed (500).'],
    ['a 404', () => new Response('nope', { status: 404 }), 'Ask is not configured.'],
    ['a dropped connection', () => { throw new TypeError('network') }, 'network']
  ])('shows an error state for %s and recovers with Retry', async (_name, failing, message) => {
    respond = failing as () => Response
    const wrapper = await mountAsk()
    await ask(wrapper, 'Why?')
    await vi.waitFor(() => expect(wrapper.text()).toContain(message))
    expect(wrapper.text()).toContain('Something went wrong')

    respond = () => sse(['text', { delta: 'Recovered.' }], ['done', {}])
    await submitButton(wrapper).trigger('click')
    await vi.waitFor(() => expect(wrapper.text()).toContain('Recovered.'))
    expect(wrapper.text()).not.toContain('Something went wrong')
    // The failed attempt's partial reply is dropped before retrying.
    expect(posts.at(-1)!.body.messages).toEqual([{ role: 'user', content: 'Why?' }])
    expect(wrapper.text()).not.toContain('Half')
  })

  it('caps the request at 50 messages of 4000 characters and skips empty replies', async () => {
    store.set('receipt-box:ask', JSON.stringify(Array.from({ length: 60 }, (_, i) => ({
      id: `m${i}`,
      role: i % 2 ? 'assistant' : 'user',
      parts: i === 59 ? [] : [{ type: 'text', text: 'x'.repeat(5000) }]
    }))))
    respond = () => sse(['done', {}])
    const wrapper = await mountAsk()
    await ask(wrapper, 'last')
    await vi.waitFor(() => expect(posts).toHaveLength(1))
    const sent = posts[0]!.body.messages
    expect(sent.length).toBeLessThanOrEqual(50)
    expect(sent.every(message => message.content.length <= 4000 && message.content !== '')).toBe(true)
    expect(sent.at(-1)).toEqual({ role: 'user', content: 'last' })
  })

  it('persists the conversation to sessionStorage, restores it, and New chat clears it', async () => {
    respond = () => sse(['text', { delta: 'Stored reply.' }], ['done', {}])
    const first = await mountAsk()
    await ask(first, 'Remember me')
    await vi.waitFor(() => expect(store.get('receipt-box:ask')).toContain('Stored reply.'))
    first.unmount()
    mounted.pop()

    const second = await mountAsk()
    expect(second.text()).toContain('Remember me')
    expect(second.text()).toContain('Stored reply.')
    await second.findAll('button').find(button => button.text() === 'New chat')!.trigger('click')
    await vi.waitFor(() => expect(second.text()).toContain('Which groceries cost unusually more this year?'))
    expect(JSON.parse(store.get('receipt-box:ask')!)).toEqual([])
    expect(second.text()).not.toContain('Remember me')
  })

  it('works when sessionStorage is unavailable or corrupt', async () => {
    vi.stubGlobal('sessionStorage', {
      getItem: () => { throw new Error('denied') },
      setItem: () => { throw new Error('full') }
    })
    respond = () => sse(['text', { delta: 'No storage needed.' }], ['done', {}])
    const wrapper = await mountAsk()
    await ask(wrapper, 'hi')
    await vi.waitFor(() => expect(wrapper.text()).toContain('No storage needed.'))

    vi.stubGlobal('sessionStorage', { getItem: () => '{"not":"an array"}', setItem: () => {} })
    const corrupt = await mountAsk()
    expect(corrupt.text()).toContain('Which groceries cost unusually more this year?')
  })

  it('ignores blank submissions', async () => {
    const wrapper = await mountAsk()
    await ask(wrapper, '   ')
    expect(posts).toHaveLength(0)
  })
})
