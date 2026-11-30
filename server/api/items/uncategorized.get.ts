import { groupUncategorizedItems, type CategoryItemSummary } from '../../../shared/utils/uncategorized-groups'
import { db } from '../../utils/db'

export default defineEventHandler(async () => {
  const items = await db()<CategoryItemSummary[]>`
    SELECT entries.item AS name, count(*)::int AS uses, categories.name AS category, foods.mealie_food_id::text AS food_id
    FROM grocery_entries entries
    LEFT JOIN grocery_item_categories mappings ON mappings.item = entries.item
    LEFT JOIN grocery_categories categories ON categories.id = mappings.category_id
    LEFT JOIN grocery_item_food_mapping foods ON foods.item = entries.item
    GROUP BY entries.item, categories.name, foods.mealie_food_id
    ORDER BY entries.item
  `
  const groups = groupUncategorizedItems(items)
  return { groups, uncategorizedNames: groups.reduce((total, group) => total + group.variants.length, 0) }
})
