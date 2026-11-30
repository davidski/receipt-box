import postgres from 'postgres'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { trigramSimilarity } from '../shared/utils/uncategorized-groups'

// Skipped locally without TEST_DATABASE_URL, but a missing URL fails on GitHub Actions so CI cannot silently skip.
const adminUrl = process.env.TEST_DATABASE_URL
if (!adminUrl && process.env.GITHUB_ACTIONS) throw new Error('TEST_DATABASE_URL is required on CI')
if (!adminUrl) console.warn('Skipping the Postgres tests: TEST_DATABASE_URL is not set')

const mock = vi.hoisted(() => ({ body: undefined as unknown, failOn: '' }))

vi.mock('h3', async importOriginal => ({
  ...await importOriginal<typeof import('h3')>(),
  readBody: async () => mock.body
}))
// Fails one chosen write after the earlier ones ran, to prove the whole save rolls back.
vi.mock('../server/utils/category-query', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../server/utils/category-query')>()
  return {
    ...actual,
    setItemCategory: async (...args: Parameters<typeof actual.setItemCategory>) => {
      if (args[1] === mock.failOn) throw new Error('write failed')
      return actual.setItemCategory(...args)
    }
  }
})

const food = '11111111-1111-4111-8111-111111111111'

describe.skipIf(!adminUrl)('uncategorized items on real Postgres', () => {
  const databaseName = `receipt_box_test_${process.pid}_${Date.now()}`
  let admin: postgres.Sql
  let sql: postgres.Sql
  let handlers: Record<string, any>
  let resetDatabase: (sql: any) => Promise<void>

  const call = (handler: string, body?: unknown) => {
    mock.body = body
    return handlers[handler]!({ node: { res: {} }, context: {} }) as Promise<any>
  }
  const addEntry = async (item: string) => {
    const [store] = await sql<{ id: string }[]>`INSERT INTO grocery_stores (name) VALUES ('Store') ON CONFLICT DO NOTHING RETURNING id::text`
    const storeId = store?.id ?? (await sql<{ id: string }[]>`SELECT id::text FROM grocery_stores LIMIT 1`)[0]!.id
    const [receipt] = await sql<{ id: string }[]>`
      INSERT INTO grocery_receipts (purchased_on, store_id) VALUES ('2026-01-01', ${storeId})
      ON CONFLICT (purchased_on, store_id) DO UPDATE SET updated_at = now() RETURNING id::text
    `
    await sql`INSERT INTO grocery_entries (receipt_id, position, item, price) VALUES (${receipt!.id}, 1, ${item}, 1)`
  }
  const categorize = async (item: string, category: string) => {
    const [row] = await sql<{ id: string }[]>`
      INSERT INTO grocery_categories (name, normalized_name) VALUES (${category}, lower(${category}))
      ON CONFLICT (normalized_name) DO UPDATE SET name = EXCLUDED.name RETURNING id::text
    `
    await sql`INSERT INTO grocery_item_categories (item, category_id) VALUES (${item}, ${row!.id})`
  }
  const mapped = async () => sql<{ item: string, name: string }[]>`
    SELECT mappings.item, categories.name FROM grocery_item_categories mappings
    JOIN grocery_categories categories ON categories.id = mappings.category_id ORDER BY mappings.item
  `

  beforeAll(async () => {
    const url = new URL(adminUrl!)
    admin = postgres(adminUrl!, { max: 1 })
    await admin.unsafe(`CREATE DATABASE ${databaseName}`)
    url.pathname = `/${databaseName}`
    process.env.DATABASE_URL = url.href
    process.env.AI_API_KEY = 'test-key'
    process.env.AI_BASE_URL = 'http://ai.invalid/v1'
    vi.stubGlobal('useRuntimeConfig', () => ({}))
    const h3 = await import('h3')
    vi.stubGlobal('defineEventHandler', h3.defineEventHandler)
    vi.stubGlobal('createError', h3.createError)
    vi.stubGlobal('readBody', h3.readBody)
    const { db, migrate } = await import('../server/utils/db')
    await migrate()
    sql = db()
    ;({ resetDatabase } = await import('../server/utils/database-reset'))
    handlers = {
      categorize: (await import('../server/api/items/categorize.post')).default,
      uncategorized: (await import('../server/api/items/uncategorized.get')).default,
      suggest: (await import('../server/api/categories/suggest.post')).default
    }
  })

  afterAll(async () => {
    vi.unstubAllGlobals()
    delete process.env.AI_API_KEY
    delete process.env.AI_BASE_URL
    await sql?.end()
    await admin?.unsafe(`DROP DATABASE IF EXISTS ${databaseName} WITH (FORCE)`)
    await admin?.end()
  })

  beforeEach(async () => {
    mock.failOn = ''
    await resetDatabase(sql)
  })

  it('categorizes only names that are still purchased and uncategorized', async () => {
    for (const item of ['Beets', 'Organic beets', 'Leeks']) await addEntry(item)
    await categorize('Leeks', 'Produce')
    const result = await call('categorize', { items: ['Beets', 'Organic beets', 'Leeks', 'Never bought'], category: 'Vegetables' })
    expect(result).toEqual({ category: 'Vegetables', items: 2, skipped: 2 })
    expect(await mapped()).toEqual([
      { item: 'Beets', name: 'Vegetables' },
      { item: 'Leeks', name: 'Produce' },
      { item: 'Organic beets', name: 'Vegetables' }
    ])
  })

  it('rolls back every write when one fails', async () => {
    for (const item of ['Beets', 'Organic beets']) await addEntry(item)
    mock.failOn = 'Organic beets'
    await expect(call('categorize', { items: ['Beets', 'Organic beets'], category: 'Vegetables' })).rejects.toThrow('write failed')
    expect(await mapped()).toEqual([])
    expect(await sql`SELECT 1 FROM grocery_categories WHERE normalized_name = 'vegetables'`).toHaveLength(0)
  })

  it('groups by name and shared Mealie food, suggesting a categorized neighbour', async () => {
    for (const item of ['Organic beets', 'Beets', 'Beets', 'Scallions', 'Green onions', '365 beets']) await addEntry(item)
    await categorize('365 beets', 'Vegetables')
    await sql`INSERT INTO mealie_foods (id, name, active, last_seen_at, synced_at) VALUES (${food}, 'Green onion', TRUE, now(), now())`
    await sql`INSERT INTO grocery_item_food_mapping VALUES ('Scallions', ${food}, 'manual', now()), ('Green onions', ${food}, 'manual', now())`
    const { groups, uncategorizedNames } = await call('uncategorized')
    expect(uncategorizedNames).toBe(4)
    expect(groups).toEqual([
      { id: 'Beets', variants: [{ name: 'Beets', uses: 2 }, { name: 'Organic beets', uses: 1 }], uses: 3, suggestion: { category: 'Vegetables', from: '365 beets' } },
      { id: 'Green onions', variants: [{ name: 'Green onions', uses: 1 }, { name: 'Scallions', uses: 1 }], uses: 2, suggestion: null }
    ])
  })

  it('sends the AI the 25 most similar categorized names per category, not the alphabetically first', async () => {
    const fillers = Array.from({ length: 26 }, (_, index) => `Aaa filler ${String(index).padStart(2, '0')}`)
    for (const item of [...fillers, 'Oat milk']) {
      await addEntry(item)
      await categorize(item, 'Dairy')
    }
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ output_text: 'Dairy' }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    expect(await call('suggest', { item: 'Soy milk' })).toEqual({ category: 'Dairy' })
    const names = JSON.parse(JSON.parse(fetchMock.mock.calls[0]![1].body).input).examples.map((example: { item: string }) => example.item)
    expect(names).toHaveLength(25)
    expect(names).toContain('Oat milk')
  })

  it('matches pg_trgm similarity', async () => {
    const pairs = [['brown egg', 'egg'], ['avocado', 'hass avocado'], ['soy milk', 'silk soy milk'], ['broccoli rabb', 'broccoli rabe']]
    for (const [left, right] of pairs) {
      const [row] = await sql<{ score: number }[]>`SELECT similarity(${left!}, ${right!})::float8 AS score`
      expect(trigramSimilarity(left!, right!)).toBeCloseTo(row!.score, 6)
    }
  })
})
