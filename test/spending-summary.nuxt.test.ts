import { mountSuspended, registerEndpoint } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import SpendingSummary from '../app/components/SpendingSummary.vue'

const storageKey = 'receipt-box:highlights-summary'
let reply: () => unknown
const mounted: Array<{ unmount: () => void }> = []
const store = new Map<string, string>()
const storage = {
  getItem: vi.fn((key: string) => store.get(key) ?? null),
  setItem: vi.fn((key: string, value: string) => { store.set(key, value) })
}

beforeEach(() => {
  store.clear()
  vi.stubGlobal('localStorage', storage)
  registerEndpoint('/api/highlights/summary', () => reply())
})

afterEach(() => {
  mounted.splice(0).forEach(wrapper => wrapper.unmount())
  vi.unstubAllGlobals()
})

async function mountSummary(period: string, settle = true) {
  const wrapper = await mountSuspended(SpendingSummary, { props: { period } })
  mounted.push(wrapper)
  if (settle) await flushPromises()
  return wrapper
}

const deferred = () => {
  let resolve!: (value: unknown) => void
  const promise = new Promise(r => { resolve = r })
  return { promise, resolve }
}
const stored = () => JSON.parse(store.get(storageKey) ?? '{}')

describe('SpendingSummary', () => {
  it('renders nothing when the server has summaries disabled', async () => {
    reply = () => ({ enabled: false })
    const wrapper = await mountSummary('d1')
    expect(wrapper.text()).toBe('')
    expect(wrapper.attributes('role')).toBe('status')
  })

  it('shows the cached summary for the newly selected period', async () => {
    localStorage.setItem(storageKey, JSON.stringify({ a1: 'Alpha cached.', b1: 'Beta cached.' }))
    reply = () => ({ enabled: true, summary: 'Alpha fresh.' })
    const wrapper = await mountSummary('a1')
    await vi.waitFor(() => expect(wrapper.text()).toContain('Alpha fresh.'))

    const gate = deferred()
    reply = () => gate.promise
    await wrapper.setProps({ period: 'b1' })
    await vi.waitFor(() => expect(wrapper.text()).toContain('Beta cached.'))
    expect(wrapper.text()).toContain('Cached · updating…')
    expect(wrapper.text()).not.toContain('Alpha')

    gate.resolve({ enabled: true, summary: 'Beta fresh.' })
    await vi.waitFor(() => expect(wrapper.text()).toMatch(/^AI summary\s*Beta fresh\.$/))
  })

  it('shows a placeholder while the first summary is in progress', async () => {
    const gate = deferred()
    reply = () => gate.promise
    const wrapper = await mountSummary('p1', false)
    await vi.waitFor(() => expect(wrapper.text()).toContain('Summarizing recent spending…'))
    expect(wrapper.find('.motion-safe\\:animate-spin').exists()).toBe(true)
    expect(wrapper.text()).toMatch(/^AI summary\s*Summarizing/)
    gate.resolve({ enabled: true, summary: 'Groceries led.' })
    await vi.waitFor(() => expect(wrapper.text()).toContain('Groceries led.'))
  })

  it('shows the cached summary, muted and badged, while updating', async () => {
    localStorage.setItem(storageKey, JSON.stringify({ c1: 'Old summary.' }))
    const gate = deferred()
    reply = () => gate.promise
    const wrapper = await mountSummary('c1', false)
    await vi.waitFor(() => expect(wrapper.text()).toContain('Cached · updating…'))
    expect(wrapper.text()).toContain('Old summary.')
    expect(wrapper.find('p').classes()).toContain('text-muted')
    expect(wrapper.text()).not.toContain('Summarizing')
    gate.resolve({ enabled: true, summary: 'New summary.' })
    await vi.waitFor(() => expect(wrapper.text()).toContain('New summary.'))
  })

  it('replaces the cache with a fresh summary', async () => {
    localStorage.setItem(storageKey, JSON.stringify({ f1: 'Old summary.', other: 'Kept.' }))
    reply = () => ({ enabled: true, summary: 'Fresh summary.' })
    const wrapper = await mountSummary('f1')
    await vi.waitFor(() => expect(wrapper.text()).toContain('Fresh summary.'))
    expect(wrapper.text()).toMatch(/^AI summary\s*Fresh summary\.$/)
    expect(wrapper.find('[aria-hidden="true"]').exists()).toBe(true)
    expect(wrapper.text()).not.toContain('Cached')
    expect(stored()).toEqual({ f1: 'Fresh summary.', other: 'Kept.' })
  })

  it('falls back to the cached summary on error or a null summary', async () => {
    localStorage.setItem(storageKey, JSON.stringify({ e1: 'Kept summary.', e2: 'Also kept.' }))
    reply = () => { throw createError({ statusCode: 500 }) }
    const failed = await mountSummary('e1')
    await vi.waitFor(() => expect(failed.text()).toMatch(/^AI summary\s*Cached\s*Kept summary\.$/))

    reply = () => ({ enabled: true, summary: null })
    const empty = await mountSummary('e2')
    await vi.waitFor(() => expect(empty.text()).toMatch(/^AI summary\s*Cached\s*Also kept\.$/))
    expect(stored()).toEqual({ e1: 'Kept summary.', e2: 'Also kept.' })
  })

  it('renders nothing on error or null with no cache', async () => {
    reply = () => ({ enabled: true, summary: null })
    const wrapper = await mountSummary('n1')
    expect(wrapper.text()).toBe('')
  })

  it('still works when storage throws', async () => {
    vi.stubGlobal('localStorage', {
      getItem: () => { throw new Error('denied') },
      setItem: () => { throw new Error('full') }
    })
    reply = () => ({ enabled: true, summary: 'No storage needed.' })
    const wrapper = await mountSummary('s1')
    await vi.waitFor(() => expect(wrapper.text()).toContain('No storage needed.'))
  })

  it('ignores a corrupt or non-object cache', async () => {
    localStorage.setItem(storageKey, 'null')
    reply = () => ({ enabled: true, summary: 'Fine.' })
    const wrapper = await mountSummary('x1')
    await vi.waitFor(() => expect(wrapper.text()).toContain('Fine.'))
    expect(stored()).toEqual({ x1: 'Fine.' })
  })
})
