import { mountSuspended, registerEndpoint } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { defineComponent, h } from 'vue'
import { beforeEach, expect, it, vi } from 'vitest'
import { createError, readBody } from 'h3'
import UncategorizedItems from '../app/components/UncategorizedItems.vue'
import { clearNuxtData } from '#imports'

const Slot = defineComponent({ setup: (_, { slots }) => () => h('div', slots.default?.()) })
const Field = defineComponent({
  props: { label: String, help: String, error: String },
  setup: (props, { slots }) => () => h('div', [h('label', props.label), slots.default?.(), props.help ? h('small', props.help) : null, props.error ? h('em', props.error) : null])
})
const Button = defineComponent({
  props: { label: String, disabled: Boolean },
  setup: (props, { attrs }) => () => h('button', { ...attrs, disabled: props.disabled }, props.label)
})
const Checkbox = defineComponent({
  props: ['modelValue', 'label'], emits: ['update:modelValue'],
  setup: (props, { emit }) => () => h('label', [h('input', { type: 'checkbox', checked: props.modelValue, onChange: (event: Event) => emit('update:modelValue', (event.target as HTMLInputElement).checked) }), props.label])
})
const Alert = defineComponent({ props: ['description'], setup: (props, { slots }) => () => h('div', { role: 'alert' }, [props.description, slots.actions?.()]) })
const CategoryInput = defineComponent({
  props: ['modelValue', 'items'], emits: ['update:modelValue', 'change'],
  setup: (props, { emit, attrs }) => () => h('select', {
    ...attrs, value: props.modelValue ?? '',
    onChange: (event: Event) => {
      const value = (event.target as HTMLSelectElement).value || null
      emit('update:modelValue', value)
      emit('change', value)
    }
  }, [h('option', { value: '' }, 'Uncategorized'), ...(props.items || []).map((name: string) => h('option', { value: name }, name))])
})

type Group = { id: string, variants: { name: string, uses: number }[], uses: number, suggestion: { category: string, from: string } | null }
let groups: Group[]
let saves: unknown[]
let suggestReply: () => unknown
let failSave: boolean
let failLoad: boolean

beforeEach(() => {
  clearNuxtData()
  groups = [
    { id: 'Organic beets', variants: [{ name: 'Organic beets', uses: 80 }, { name: 'Beets', uses: 16 }, { name: 'Beet greens', uses: 1 }], uses: 97, suggestion: { category: 'Vegetables', from: '365 beets' } },
    { id: 'Dubliner cheese', variants: [{ name: 'Dubliner cheese', uses: 104 }], uses: 104, suggestion: null }
  ]
  saves = []
  failSave = false
  failLoad = false
  suggestReply = () => ({ category: 'Dairy and Eggs' })
  registerEndpoint('/api/items/uncategorized', () => {
    if (failLoad) throw createError({ statusCode: 500 })
    return { groups, uncategorizedNames: groups.reduce((total, group) => total + group.variants.length, 0) }
  })
  registerEndpoint('/api/categories/suggest', { method: 'POST', handler: () => suggestReply() })
  registerEndpoint('/api/items/categorize', { method: 'POST', handler: async (event) => {
    const body = await readBody(event)
    if (failSave) throw createError({ statusCode: 400, statusMessage: 'Category is required' })
    saves.push(body)
    groups = groups.map((group) => {
      const variants = group.variants.filter(variant => !body.items.includes(variant.name))
      return { ...group, id: variants[0]?.name ?? group.id, variants }
    }).filter(group => group.variants.length)
    return { category: body.category, items: body.items.length }
  } })
})

async function mount() {
  const wrapper = await mountSuspended(UncategorizedItems, {
    props: { categories: ['Vegetables', 'Dairy and Eggs'] },
    global: { stubs: { UCard: Slot, UFormField: Field, UButton: Button, UCheckbox: Checkbox, UAlert: Alert, UBadge: true, UIcon: true, CategoryInput } }
  })
  await flushPromises()
  return wrapper
}

const groupItems = (wrapper: Awaited<ReturnType<typeof mount>>) => wrapper.findAll('[data-testid="uncategorized-group"]')
const button = (scope: { findAll: (selector: string) => any[] }, label: string) => scope.findAll('button').find(item => item.text() === label)

it('prefills a neighbour suggestion and saves only the ticked names', async () => {
  const wrapper = await mount()
  expect(wrapper.text()).toContain('4 names without a category, in 2 groups.')
  const [beets] = groupItems(wrapper)
  expect((beets!.find('select').element as HTMLSelectElement).value).toBe('Vegetables')
  expect(beets!.text()).toContain('Suggested from “365 beets”')

  await beets!.findAll('input[type="checkbox"]')[2]!.setValue(false)
  await button(beets!, 'Save 2')!.trigger('click')
  await flushPromises()

  expect(saves).toEqual([{ items: ['Organic beets', 'Beets'], category: 'Vegetables' }])
  await vi.waitFor(() => expect(wrapper.text()).toContain('Set 2 names to Vegetables.'))
  expect(wrapper.emitted('saved')).toHaveLength(1)
  // The unticked name regroups under its own id and starts with no stale exclusion or category.
  const remaining = groupItems(wrapper).find(group => group.text().includes('Beet greens'))!
  expect(remaining.text()).toContain('Save 1')
})

it('re-ticking a name includes it again, and Save stays disabled without a category', async () => {
  suggestReply = () => ({ category: null })
  const wrapper = await mount()
  const [beets, cheese] = groupItems(wrapper)
  const box = beets!.findAll('input[type="checkbox"]')[0]!
  await box.setValue(false)
  expect(button(beets!, 'Save 2')).toBeTruthy()
  await box.setValue(true)
  expect(button(beets!, 'Save 3')).toBeTruthy()

  expect(cheese!.findAll('input[type="checkbox"]')).toHaveLength(0)
  expect(cheese!.text()).toContain('No suggestion found')
  expect(button(cheese!, 'Save 1')!.attributes('disabled')).toBeDefined()
  await cheese!.find('select').setValue('Dairy and Eggs')
  expect(button(cheese!, 'Save 1')!.attributes('disabled')).toBeUndefined()
})

it('asks AI once for each shown group without a neighbour suggestion', async () => {
  const asked: string[] = []
  suggestReply = async () => ({ category: 'Dairy and Eggs' })
  registerEndpoint('/api/categories/suggest', { method: 'POST', handler: async (event) => {
    asked.push((await readBody(event)).item)
    return suggestReply()
  } })
  const wrapper = await mount()
  const cheese = groupItems(wrapper)[1]!
  await vi.waitFor(() => expect(cheese.text()).toContain('Suggested by AI'))
  expect(asked).toEqual(['Dubliner cheese'])
  expect((cheese.find('select').element as HTMLSelectElement).value).toBe('Dairy and Eggs')
  expect(cheese.text()).toContain('Suggested by AI')
  expect(wrapper.findAll('button').some(item => item.text() === 'Suggest')).toBe(false)
  await cheese.find('select').setValue('')
  await flushPromises()
  expect(asked).toHaveLength(1)
})

it('keeps a category picked while the suggestion was pending', async () => {
  let release!: (value: unknown) => void
  suggestReply = () => new Promise(resolve => { release = resolve })
  const wrapper = await mount()
  const cheese = () => groupItems(wrapper)[1]!
  expect(cheese().text()).toContain('Suggesting…')
  await cheese().find('select').setValue('Vegetables')
  release({ category: 'Dairy and Eggs' })
  await flushPromises()
  expect((cheese().find('select').element as HTMLSelectElement).value).toBe('Vegetables')
})

it('stays quiet when AI suggestions fail', async () => {
  suggestReply = () => { throw createError({ statusCode: 502, statusMessage: 'Category suggestion is unavailable' }) }
  const wrapper = await mount()
  const cheese = groupItems(wrapper)[1]!
  expect((cheese.find('select').element as HTMLSelectElement).value).toBe('')
  expect(cheese.text()).not.toContain('unavailable')
  expect(cheese.text()).not.toContain('Suggest')
})

it('shows a save error and keeps the group', async () => {
  failSave = true
  const wrapper = await mount()
  await button(groupItems(wrapper)[0]!, 'Save 3')!.trigger('click')
  await flushPromises()
  expect(groupItems(wrapper)[0]!.text()).toContain('Category is required')
  expect(groupItems(wrapper)).toHaveLength(2)
})

it('shows more groups on request and an empty state when done', async () => {
  groups = Array.from({ length: 25 }, (_, index) => ({ id: `Item ${index}`, variants: [{ name: `Item ${index}`, uses: 1 }], uses: 1, suggestion: null }))
  const wrapper = await mount()
  expect(groupItems(wrapper)).toHaveLength(10)
  await button(wrapper, 'Show 10 more')!.trigger('click')
  expect(groupItems(wrapper)).toHaveLength(20)
  await button(wrapper, 'Show 10 more')!.trigger('click')
  expect(groupItems(wrapper)).toHaveLength(25)
  expect(button(wrapper, 'Show 10 more')).toBeUndefined()

  groups = []
  clearNuxtData()
  const empty = await mount()
  expect(empty.text()).toContain('Every item has a category')
})

it('offers a retry when loading fails', async () => {
  failLoad = true
  const wrapper = await mount()
  expect(wrapper.text()).toContain('Could not load uncategorized items.')
  failLoad = false
  await button(wrapper, 'Try again')!.trigger('click')
  await flushPromises()
  expect(groupItems(wrapper)).toHaveLength(2)
})

it('says nothing when AI is not configured', async () => {
  suggestReply = () => ({ category: null, available: false })
  const wrapper = await mount()
  await flushPromises()
  const cheese = groupItems(wrapper)[1]!
  expect(cheese.text()).not.toContain('No suggestion found')
  expect(cheese.text()).not.toContain('Suggesting…')
})

it.each([
  [{ items: 1, skipped: 2 }, 'Set 1 name to Vegetables. 2 already changed elsewhere and were skipped.'],
  [{ items: 2, skipped: 1 }, 'Set 2 names to Vegetables. 1 already changed elsewhere and was skipped.'],
  [{ items: 0, skipped: 3 }, 'Nothing saved: those names were already categorized or renamed.']
])('reports what the server actually saved: %j', async (reply, message) => {
  registerEndpoint('/api/items/categorize', { method: 'POST', handler: () => ({ category: 'Vegetables', ...reply }) })
  const wrapper = await mount()
  await button(groupItems(wrapper)[0]!, 'Save 3')!.trigger('click')
  await vi.waitFor(() => expect(wrapper.text()).toContain(message))
})

it('blocks saving more than 100 names at once until some are unticked', async () => {
  const variants = Array.from({ length: 101 }, (_, index) => ({ name: `Bean ${index}`, uses: 1 }))
  groups = [{ id: 'Bean 0', variants, uses: 101, suggestion: { category: 'Vegetables', from: 'Beans' } }]
  const wrapper = await mount()
  const group = groupItems(wrapper)[0]!
  expect(button(group, 'Save 101')!.attributes('disabled')).toBeDefined()
  expect(group.text()).toContain('Untick names to save at most 100 at once.')
  await group.findAll('input[type="checkbox"]')[100]!.setValue(false)
  expect(button(group, 'Save 100')!.attributes('disabled')).toBeUndefined()
  expect(group.text()).not.toContain('Untick names')
})
