import { normalizeCategory } from '../../../shared/utils/category'
import { maxCategorizeItems } from '../../../shared/utils/uncategorized-groups'
import { lockItemWrites, setItemCategory } from '../../utils/category-query'
import { db } from '../../utils/db'

export default defineEventHandler(async (event) => {
  const body = await readBody<{ items?: unknown, category?: unknown }>(event)
  const items = Array.isArray(body?.items)
    ? [...new Set(body.items.filter((item): item is string => typeof item === 'string').map(item => item.trim()).filter(Boolean))]
    : []
  let category: string | null | undefined
  try {
    category = normalizeCategory(body?.category)
  } catch (error) {
    throw createError({ statusCode: 400, statusMessage: error instanceof Error ? error.message : 'Invalid category' })
  }
  if (!category) throw createError({ statusCode: 400, statusMessage: 'A category is required' })
  if (!items.length) throw createError({ statusCode: 400, statusMessage: 'Choose at least one item' })
  if (items.length > maxCategorizeItems) throw createError({ statusCode: 400, statusMessage: 'Too many items were selected' })
  if (items.some(item => item.length > 200)) throw createError({ statusCode: 400, statusMessage: 'An item name is too long' })

  return db().begin(async (tx) => {
    await lockItemWrites(tx)
    // Only names still purchased and still uncategorized: a stale page must not create orphan mappings or overwrite a newer choice.
    const open = await tx<{ item: string }[]>`
      SELECT DISTINCT entries.item FROM grocery_entries entries
      WHERE entries.item = ANY(${items}::text[])
        AND NOT EXISTS (SELECT 1 FROM grocery_item_categories mappings WHERE mappings.item = entries.item)
    `
    for (const { item } of open) await setItemCategory(tx, item, category)
    return { category, items: open.length, skipped: items.length - open.length }
  })
})
