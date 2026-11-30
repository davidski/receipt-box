import { normalizeCategory } from '../../../shared/utils/category'
import { setItemCategory } from '../../utils/category-query'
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
  if (items.length > 100) throw createError({ statusCode: 400, statusMessage: 'Too many items were selected' })

  await db().begin(async (tx) => {
    for (const item of items) await setItemCategory(tx, item, category)
  })
  return { category, items: items.length }
})
