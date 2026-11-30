import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { groupUncategorizedItems, productKey, trigramSimilarity } from '../shared/utils/uncategorized-groups.ts'

const item = (name, uses = 1, category = null, foodId = null) => ({ name, uses, category, foodId })
const names = group => group.variants.map(variant => variant.name)

describe('uncategorized item groups', () => {
  test('product keys drop purchase noise, digits, punctuation and plurals', () => {
    assert.equal(productKey('365 Organic Large Brown Eggs 12 ct'), 'brown egg')
    assert.equal(productKey('Justin’s peanut butter - packet'), 'justin s peanut butter')
    assert.equal(productKey("Justin's"), productKey('Justin’s'))
    assert.equal(productKey('Grass'), 'grass')
    assert.equal(productKey('365 organic'), '')
  })

  test('trigram similarity matches Postgres pg_trgm values', () => {
    assert.equal(trigramSimilarity('brown egg', 'egg'), 0.4)
    assert.equal(trigramSimilarity('avocado', 'hass avocado').toFixed(4), '0.6154')
    assert.equal(trigramSimilarity('', 'egg'), 0)
  })

  test('groups spelling variants and orders groups and variants by uses', () => {
    const groups = groupUncategorizedItems([
      item('Beets', 16), item('Organic beets', 80),
      item('Hass Avocado', 5), item('Avocado large', 6), item('Organic avocados', 14),
      item('Dubliner cheese', 104)
    ])
    assert.deepEqual(groups.map(names), [['Dubliner cheese'], ['Organic beets', 'Beets'], ['Organic avocados', 'Avocado large', 'Hass Avocado']])
    assert.deepEqual(groups.map(group => [group.id, group.uses]), [['Dubliner cheese', 104], ['Organic beets', 96], ['Organic avocados', 25]])
  })

  test('keeps unrelated products apart, including names that are only noise', () => {
    const groups = groupUncategorizedItems([item('365 organic brown rice'), item('365 organic large brown eggs'), item('365'), item('Organic')])
    assert.equal(groups.length, 4)
    assert.ok(groups.every(group => group.variants.length === 1))
  })

  test('names mapped to the same Mealie food group even when spelled differently', () => {
    const groups = groupUncategorizedItems([item('Scallions', 3, null, 'food-1'), item('Green onions', 5, null, 'food-1'), item('Leeks', 1, null, 'food-2')])
    assert.deepEqual(groups.map(names), [['Green onions', 'Scallions'], ['Leeks']])
  })

  test('suggests the category with the most uses among categorized neighbours', () => {
    const [group] = groupUncategorizedItems([
      item('Broccoli rabb', 21),
      item('Organic broccoli rabb', 4, 'Vegetables'),
      item('Broccoli rabbs', 1, 'Produce'),
      item('Fresh broccoli rabb', 2, 'Vegetables')
    ])
    assert.deepEqual(names(group), ['Broccoli rabb'])
    assert.deepEqual(group.suggestion, { category: 'Vegetables', from: 'Organic broccoli rabb' })
  })

  test('leaves out fully categorized groups and has no suggestion without neighbours', () => {
    const groups = groupUncategorizedItems([item('Milk', 9, 'Dairy'), item('Organic milk', 2, 'Dairy'), item('Tofu', 3)])
    assert.deepEqual(groups, [{ id: 'Tofu', variants: [{ name: 'Tofu', uses: 3 }], uses: 3, suggestion: null }])
    assert.deepEqual(groupUncategorizedItems([]), [])
  })

  test('a categorized name votes but never links two unrelated uncategorized names', () => {
    const groups = groupUncategorizedItems([item('Peanut butter', 3), item('Peanut butter cups', 1, 'Snacks'), item('Butter cups', 2)])
    assert.deepEqual(groups.map(names), [['Peanut butter'], ['Butter cups']])
    assert.deepEqual(groups.map(group => group.suggestion?.category), ['Snacks', 'Snacks'])
  })
})
