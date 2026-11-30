import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as h3 from 'h3'

const mock = vi.hoisted(() => ({ categories: [] as { name: string }[], examples: [] as { category: string, item: string }[], queries: 0, sql: '' }))
vi.mock('../server/utils/db', () => ({
  db: () => (strings: TemplateStringsArray) => {
    mock.queries++
    if (strings.join('').includes('row_number')) mock.sql = strings.join('')
    return Promise.resolve(strings.join('').includes('row_number') ? mock.examples : mock.categories)
  }
}))

vi.stubGlobal('defineEventHandler', h3.defineEventHandler)
const { default: suggest } = await import('../server/api/categories/suggest.post')

const fetchMock = vi.fn()
const reply = (text: string) => new Response(JSON.stringify({ output_text: text }), { status: 200 })
const event = (body: unknown) => {
  const raw = JSON.stringify(body)
  return { method: 'POST', node: { req: { method: 'POST', url: '/api/categories/suggest', headers: { 'content-type': 'application/json' }, body: raw }, res: {} }, context: {}, _requestBody: raw } as any
}

beforeEach(() => {
  mock.categories = [{ name: 'Dairy' }, { name: 'Produce' }]
  mock.examples = [{ category: 'Dairy', item: 'Milk' }, { category: 'Produce', item: 'Apples' }]
  mock.queries = 0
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

describe('POST /api/categories/suggest', () => {
  it.each([[{}], [{ item: '   ' }], [{ item: 42 }], [{ item: 'x'.repeat(201) }]])('rejects invalid item %j', async body => {
    await expect(suggest(event(body))).rejects.toMatchObject({ statusCode: 400 })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('accepts a 200-character item', async () => {
    fetchMock.mockResolvedValue(reply('Dairy'))
    expect(await suggest(event({ item: 'x'.repeat(200) }))).toEqual({ category: 'Dairy' })
  })

  it('returns null without querying when AI is not configured', async () => {
    delete process.env.AI_API_KEY
    expect(await suggest(event({ item: 'Yogurt' }))).toEqual({ category: null, available: false })
    expect(mock.queries).toBe(0)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('returns the stored category name for a case-insensitive match, sending categories and examples', async () => {
    fetchMock.mockResolvedValue(reply(' dairy '))
    expect(await suggest(event({ item: ' Yogurt ' }))).toEqual({ category: 'Dairy' })
    const payload = JSON.parse(JSON.parse(fetchMock.mock.calls[0][1].body).input)
    expect(payload).toEqual({ item: 'Yogurt', categories: ['Dairy', 'Produce'], examples: mock.examples })
    expect(mock.sql).toContain('similarity(mappings.item, ')
  })

  it.each(['NONE', 'Bakery'])('returns null when the provider answers %s', async text => {
    fetchMock.mockResolvedValue(reply(text))
    expect(await suggest(event({ item: 'Bread' }))).toEqual({ category: null })
  })

  it('answers 502 when the provider fails, so clients can retry', async () => {
    fetchMock.mockResolvedValue(new Response('{}', { status: 429 }))
    await expect(suggest(event({ item: 'Bread' }))).rejects.toMatchObject({ statusCode: 502 })
  })

  it('returns null without calling the provider when no examples exist', async () => {
    mock.examples = []
    expect(await suggest(event({ item: 'Bread' }))).toEqual({ category: null })
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
