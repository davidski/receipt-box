import { beforeEach, describe, expect, it, vi } from 'vitest'
import * as h3 from 'h3'

const mock = vi.hoisted(() => ({ rows: [] as unknown[], writes: [] as [string, string | null][], failOn: '' }))
vi.mock('../server/utils/db', () => ({
  db: () => Object.assign(() => Promise.resolve(mock.rows), { begin: (work: (tx: unknown) => Promise<unknown>) => work('tx') })
}))
vi.mock('../server/utils/category-query', () => ({
  setItemCategory: vi.fn(async (tx: string, item: string, category: string | null) => {
    expect(tx).toBe('tx')
    if (item === mock.failOn) throw new Error('write failed')
    mock.writes.push([item, category])
  })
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
  mock.writes = []
  mock.failOn = ''
})

describe('POST /api/items/categorize', () => {
  it('writes the category to every distinct trimmed name in one transaction', async () => {
    expect(await categorize(event({ items: [' Beets ', 'Organic beets', 'Beets', '', 7], category: ' Vegetables ' }))).toEqual({ category: 'Vegetables', items: 2 })
    expect(mock.writes).toEqual([['Beets', 'Vegetables'], ['Organic beets', 'Vegetables']])
  })

  it('accepts 100 names', async () => {
    const items = Array.from({ length: 100 }, (_, index) => `Item ${index}`)
    expect(await categorize(event({ items, category: 'Pantry' }))).toEqual({ category: 'Pantry', items: 100 })
  })

  it.each([
    [{ items: ['Beets'] }, 'A category is required'],
    [{ items: ['Beets'], category: null }, 'A category is required'],
    [{ items: ['Beets'], category: '  ' }, 'Category is required'],
    [{ items: ['Beets'], category: 4 }, 'Category must be a string or null'],
    [{ items: [], category: 'Fruit' }, 'Choose at least one item'],
    [{ items: 'Beets', category: 'Fruit' }, 'Choose at least one item'],
    [{ items: Array.from({ length: 101 }, (_, index) => `Item ${index}`), category: 'Fruit' }, 'Too many items were selected']
  ])('rejects %j', async (body, message) => {
    await expect(categorize(event(body))).rejects.toMatchObject({ statusCode: 400, statusMessage: message })
    expect(mock.writes).toEqual([])
  })

  it('propagates a failed write so the transaction rolls back', async () => {
    mock.failOn = 'Organic beets'
    await expect(categorize(event({ items: ['Beets', 'Organic beets'], category: 'Vegetables' }))).rejects.toThrow('write failed')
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
