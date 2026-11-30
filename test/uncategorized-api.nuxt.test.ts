import { beforeEach, describe, expect, it, vi } from 'vitest'
import * as h3 from 'h3'

const mock = vi.hoisted(() => ({ rows: [] as unknown[], queries: 0 }))
vi.mock('../server/utils/db', () => ({
  db: () => Object.assign(() => { mock.queries++; return Promise.resolve(mock.rows) }, { begin: () => { mock.queries++ } })
}))

vi.stubGlobal('defineEventHandler', h3.defineEventHandler)
vi.stubGlobal('readBody', h3.readBody)
vi.stubGlobal('createError', h3.createError)
const { default: categorize } = await import('../server/api/items/categorize.post')
const { default: uncategorized } = await import('../server/api/items/uncategorized.get')

const event = (body: unknown) => {
  const raw = JSON.stringify(body)
  return { method: 'POST', node: { req: { method: 'POST', url: '/api/items/categorize', headers: { 'content-type': 'application/json' }, body: raw }, res: {} }, context: {}, _requestBody: raw } as any
}

beforeEach(() => {
  mock.rows = []
  mock.queries = 0
})

// Writes are covered on real Postgres in uncategorized-postgres.nuxt.test.ts; these reject bad input before any query.
describe('POST /api/items/categorize', () => {
  it.each([
    [{ items: ['Beets'] }, 'A category is required'],
    [{ items: ['Beets'], category: null }, 'A category is required'],
    [{ items: ['Beets'], category: '  ' }, 'Category is required'],
    [{ items: ['Beets'], category: 4 }, 'Category must be a string or null'],
    [{ items: [], category: 'Fruit' }, 'Choose at least one item'],
    [{ items: 'Beets', category: 'Fruit' }, 'Choose at least one item'],
    [{ items: Array.from({ length: 101 }, (_, index) => `Item ${index}`), category: 'Fruit' }, 'Too many items were selected'],
    [{ items: ['x'.repeat(201)], category: 'Fruit' }, 'An item name is too long']
  ])('rejects %j', async (body, message) => {
    await expect(categorize(event(body))).rejects.toMatchObject({ statusCode: 400, statusMessage: message })
    expect(mock.queries).toBe(0)
  })

})

describe('GET /api/items/uncategorized', () => {
  it('groups uncategorized names and counts them', async () => {
    mock.rows = [
      { name: 'Organic beets', uses: 80, category: null, foodId: null },
      { name: 'Beets', uses: 16, category: null, foodId: null },
      { name: '365 beets', uses: 2, category: 'Vegetables', foodId: null },
      { name: 'Milk', uses: 9, category: 'Dairy', foodId: null }
    ]
    const result = await uncategorized({} as any)
    expect(result.uncategorizedNames).toBe(2)
    expect(result.groups).toEqual([{ id: 'Organic beets', variants: [{ name: 'Organic beets', uses: 80 }, { name: 'Beets', uses: 16 }], uses: 96, suggestion: { category: 'Vegetables', from: '365 beets' } }])
  })
})
