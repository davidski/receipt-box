import { createError, defineEventHandler, readBody } from 'h3'
import { aiConfig, suggestItemCategory } from '../../utils/ai'
import { db } from '../../utils/db'

export default defineEventHandler(async (event) => {
  const body = await readBody<{ item?: unknown }>(event)
  const item = typeof body?.item === 'string' ? body.item.trim() : ''
  if (!item || item.length > 200) throw createError({ statusCode: 400, statusMessage: 'A valid item name is required' })
  const config = aiConfig()
  // available: false tells clients AI is off, so they don't report "no suggestion" for every item.
  if (!config) return { category: null, available: false }

  const sql = db()
  const [categoryRows, examples] = await Promise.all([
    sql<{ name: string }[]>`SELECT name FROM grocery_categories ORDER BY lower(name), name`,
    sql<{ category: string, item: string }[]>`
    SELECT category, item FROM (
      SELECT categories.name AS category, mappings.item,
        -- The most similar names per category, so the model sees neighbours of this item rather than the alphabetically first ones.
        row_number() OVER (PARTITION BY categories.id ORDER BY similarity(mappings.item, ${item}) DESC, lower(mappings.item), mappings.item) AS rank
      FROM grocery_item_categories mappings
      INNER JOIN grocery_categories categories ON categories.id = mappings.category_id
    ) assigned
    WHERE rank <= 25
    ORDER BY lower(category), category, lower(item), item
    `
  ])
  try {
    return { category: await suggestItemCategory(config, item, examples, categoryRows.map(row => row.name)) }
  } catch {
    throw createError({ statusCode: 502, statusMessage: 'Category suggestion is unavailable' })
  }
})
