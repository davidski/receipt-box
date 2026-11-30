export type CategoryItemSummary = {
  name: string
  uses: number
  category: string | null
  foodId?: string | null
}

export type UncategorizedGroup = {
  id: string
  variants: { name: string, uses: number }[]
  uses: number
  suggestion: { category: string, from: string } | null
}

// Words that describe the purchase, not the product; stripping them lets "365 organic large brown eggs" meet "Brown eggs".
const noiseWords = new Set(['o', 'organic', 'organics', 'fresh', 'large', 'medium', 'small', 'big', 'mini', 'extra', 'raw', 'original', 'natural', 'salted', 'unsalted', 'pack', 'packet', 'oz', 'lb', 'lbs', 'ct', 'pk', 'g', 'kg', 'ml', 'l'])

// Tuned on the real item list: lower values chain unrelated products (canned + cherry tomatoes), higher ones miss spelling variants.
export const groupSimilarity = 0.6
// One save writes at most this many names, keeping the item-write lock short.
export const maxCategorizeItems = 100

export function productKey(name: string) {
  return name
    .normalize('NFKC')
    .toLocaleLowerCase('en-US')
    .replaceAll(/[^\p{L}\s]+/gu, ' ')
    .split(/\s+/)
    .filter(word => word && !noiseWords.has(word))
    .map(word => word.length > 3 && word.endsWith('s') && !word.endsWith('ss') ? word.slice(0, -1) : word)
    .join(' ')
}

// Same trigram scheme as Postgres pg_trgm, so thresholds match what similarity() reports.
function trigrams(key: string) {
  const grams = new Set<string>()
  for (const word of key.split(' ').filter(Boolean)) {
    const padded = `  ${word} `
    for (let index = 0; index + 3 <= padded.length; index += 1) grams.add(padded.slice(index, index + 3))
  }
  return grams
}

function setSimilarity(a: Set<string>, b: Set<string>) {
  if (!a.size || !b.size) return 0
  let shared = 0
  for (const gram of a) if (b.has(gram)) shared += 1
  return shared / (a.size + b.size - shared)
}

export function trigramSimilarity(left: string, right: string) {
  return setSimilarity(trigrams(left), trigrams(right))
}

export function groupUncategorizedItems(items: CategoryItemSummary[]): UncategorizedGroup[] {
  const open = items.filter(item => !item.category)
  const categorized = items.filter(item => item.category)
  const parents = open.map((_, index) => index)
  const find = (index: number): number => parents[index] === index ? index : (parents[index] = find(parents[index]!))
  const grams = open.map(item => trigrams(productKey(item.name)))
  const related = (index: number, item: CategoryItemSummary, itemGrams: Set<string>) =>
    Boolean(item.foodId && item.foodId === open[index]!.foodId) || setSimilarity(grams[index]!, itemGrams) >= groupSimilarity

  // Only uncategorized names link groups; a categorized name joining two would chain unrelated products into one save.
  // ponytail: O(n²) pair scan, fine for a household's ~1.3k names; use a pg_trgm index if names reach tens of thousands.
  for (let left = 0; left < open.length; left += 1) {
    for (let right = left + 1; right < open.length; right += 1) {
      if (related(left, open[right]!, grams[right]!)) parents[find(left)] = find(right)
    }
  }

  const members = new Map<number, CategoryItemSummary[]>()
  open.forEach((item, index) => members.set(find(index), [...(members.get(find(index)) ?? []), item]))

  // Categorized names only vote: each counts once for every group holding a name it resembles.
  const votes = new Map<number, Map<string, { uses: number, from: string }>>()
  for (const item of [...categorized].sort((a, b) => b.uses - a.uses)) {
    const itemGrams = trigrams(productKey(item.name))
    const roots = new Set(open.map((_, index) => index).filter(index => related(index, item, itemGrams)).map(find))
    for (const root of roots) {
      const tally = votes.get(root) ?? new Map<string, { uses: number, from: string }>()
      const vote = tally.get(item.category!)
      tally.set(item.category!, { uses: (vote?.uses ?? 0) + item.uses, from: vote?.from ?? item.name })
      votes.set(root, tally)
    }
  }

  return [...members].map(([root, group]) => {
    const variants = group.sort((a, b) => b.uses - a.uses || a.name.localeCompare(b.name))
    const best = [...(votes.get(root) ?? [])].sort((a, b) => b[1].uses - a[1].uses)[0]
    return {
      id: variants[0]!.name,
      variants: variants.map(({ name, uses }) => ({ name, uses })),
      uses: variants.reduce((total, item) => total + item.uses, 0),
      suggestion: best ? { category: best[0], from: best[1].from } : null
    }
  }).sort((a, b) => b.uses - a.uses || a.id.localeCompare(b.id))
}
