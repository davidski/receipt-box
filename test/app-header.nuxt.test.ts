import { mountSuspended, registerEndpoint } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import AppHeader from '../app/components/AppHeader.vue'

const mounted: Array<{ unmount: () => void }> = []
beforeEach(() => registerEndpoint('/api/auth/config', () => ({ enabled: false })))
afterEach(() => mounted.splice(0).forEach(wrapper => wrapper.unmount()))

async function navAt(route: string) {
  const wrapper = await mountSuspended(AppHeader, { route })
  mounted.push(wrapper)
  await flushPromises()
  return wrapper.get('nav[aria-label="Main navigation"]')
}

describe('App header recipe navigation', () => {
  it('has one Recipes entry linking to /recipes and no separate Recipe entry', async () => {
    const nav = await navAt('/')
    const labels = nav.findAll('a').map(a => a.text())
    expect(labels.filter(label => label.startsWith('Recipe'))).toEqual(['Recipes'])
    expect(nav.findAll('a').find(a => a.text() === 'Recipes')!.attributes('href')).toBe('/recipes')
  })

  it.each(['/recipes', '/recipe', '/mealie-recipes', '/mealie-recipes/curry'])('marks Recipes active on %s', async (route) => {
    const nav = await navAt(route)
    expect(nav.findAll('a').find(a => a.text() === 'Recipes')!.attributes('aria-current')).toBe('page')
  })

  it('does not mark Recipes active elsewhere', async () => {
    const nav = await navAt('/highlights')
    expect(nav.findAll('a').find(a => a.text() === 'Recipes')!.attributes('aria-current')).toBeUndefined()
  })
})

describe('App header at large text sizes', () => {
  async function headerNav() {
    const wrapper = await mountSuspended(AppHeader, { route: '/' })
    mounted.push(wrapper)
    await flushPromises()
    return wrapper.get('header nav')
  }

  it('lets the header navigation wrap its links instead of overflowing the header', async () => {
    expect((await headerNav()).classes()).toContain('flex-wrap')
  })

  it('keeps a visible text label on every header navigation link', async () => {
    const nav = await headerNav()
    expect(nav.findAll('a').map(a => a.text())).toEqual(['Receipts', 'Highlights', 'Recipes', 'Manage'])
  })
})

describe('App header version', () => {
  it('shows the build version linking to the GitHub repository', async () => {
    const wrapper = await mountSuspended(AppHeader, { route: '/' })
    mounted.push(wrapper)
    await flushPromises()
    const version = wrapper.get('a.app-version')
    expect(version.text()).toBe('dev')
    expect(version.attributes('href')).toBe('https://github.com/davidski/receipt-box')
    expect(version.attributes('aria-label')).toBe('Version dev, view source on GitHub')
  })
})
