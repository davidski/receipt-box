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
const noiseWords = new Set(['365', 'o', 'organic', 'organics', 'fresh', 'large', 'medium', 'small', 'big', 'mini', 'extra', 'raw', 'original', 'natural', 'salted', 'unsalted', 'pack', 'packet', 'oz', 'lb', 'lbs', 'ct', 'pk', 'g', 'kg', 'ml', 'l'])

// Tuned on the real item list: lower values chain unrelated products (canned + cherry tomatoes), higher ones miss spelling variants.
export const groupSimilarity = 0.6

export function productKey(name: string) {
  return name
    .normalize('NFKC')
    .toLocaleLowerCase('en-US')
    .replaceAll(/[‘’ʼ]/g, "'")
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
  const parents = items.map((_, index) => index)
  const find = (index: number): number => parents[index] === index ? index : (parents[index] = find(parents[index]!))
  const union = (left: number, right: number) => { parents[find(left)] = find(right) }
  const grams = items.map(item => trigrams(productKey(item.name)))
  const foods = new Map<string, number>()

  // ponytail: O(n²) pair scan, fine for a household's ~1.3k names; use a pg_trgm index if names reach tens of thousands.
  for (let left = 0; left < items.length; left += 1) {
    const food = items[left]!.foodId
    if (food) {
      if (foods.has(food)) union(left, foods.get(food)!)
      else foods.set(food, left)
    }
    for (let right = left + 1; right < items.length; right += 1) {
      if (items[left]!.category && items[right]!.category) continue
      if (setSimilarity(grams[left]!, grams[right]!) >= groupSimilarity) union(left, right)
    }
  }

  const members = new Map<number, CategoryItemSummary[]>()
  items.forEach((item, index) => {
    const root = find(index)
    members.set(root, [...(members.get(root) ?? []), item])
  })

  const groups: UncategorizedGroup[] = []
  for (const group of members.values()) {
    const variants = group.filter(item => !item.category).sort((a, b) => b.uses - a.uses || a.name.localeCompare(b.name))
    if (!variants.length) continue
    const votes = new Map<string, { uses: number, from: string }>()
    for (const item of group.filter(member => member.category).sort((a, b) => b.uses - a.uses)) {
      const vote = votes.get(item.category!)
      votes.set(item.category!, { uses: (vote?.uses ?? 0) + item.uses, from: vote?.from ?? item.name })
    }
    const best = [...votes].sort((a, b) => b[1].uses - a[1].uses)[0]
    groups.push({
      id: variants[0]!.name,
      variants: variants.map(({ name, uses }) => ({ name, uses })),
      uses: variants.reduce((total, item) => total + item.uses, 0),
      suggestion: best ? { category: best[0], from: best[1].from } : null
    })
  }
  return groups.sort((a, b) => b.uses - a.uses || a.id.localeCompare(b.id))
}
