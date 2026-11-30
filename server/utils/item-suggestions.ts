import type { db } from './db'

// Latest purchase per item whose name contains `search`, best match first. Shared by the item suggestions API and the Ask tools.
export function itemSuggestions(sql: ReturnType<typeof db>, search: string, limit: number) {
  return sql`
    WITH latest_items AS (
      SELECT DISTINCT ON (lower(item))
        item AS value, location, size, unit, price, cost_per_unit, category,
        purchased_on AS last_used
      FROM grocery_entry_details
      WHERE (${search} = '' OR item ILIKE ${`%${search}%`})
      ORDER BY lower(item), purchased_on DESC, id DESC
    )
    SELECT value, location, size, unit, price, cost_per_unit, category, last_used
    FROM latest_items
    ORDER BY
      CASE
        WHEN lower(value) = lower(${search}) THEN 0
        WHEN value ILIKE ${`${search}%`} THEN 1
        ELSE 2
      END,
      last_used DESC,
      lower(value)
    LIMIT ${limit}
  `
}
