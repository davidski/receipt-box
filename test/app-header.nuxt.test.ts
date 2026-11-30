import { mockNuxtImport, mountSuspended, registerEndpoint } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { clearNuxtData } from '#app'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import AppHeader from '../app/components/AppHeader.vue'

const runtimeVersion = vi.hoisted(() => ({ value: 'dev' }))
mockNuxtImport('useRuntimeConfig', () => () => ({
  app: { baseURL: '/' },
  public: { appVersion: runtimeVersion.value }
}))

const mounted: Array<{ unmount: () => void }> = []
beforeEach(() => {
  runtimeVersion.value = 'dev'
  return registerEndpoint('/api/auth/config', () => ({ enabled: false }))
})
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

async function versionLinkFor(appVersion: string) {
  runtimeVersion.value = appVersion
  const wrapper = await mountSuspended(AppHeader, { route: '/' })
  mounted.push(wrapper)
  await flushPromises()
  return wrapper.get('a.app-version')
}

describe('App header build label', () => {
  it('links the version to the GitHub repository', async () => {
    const build = await versionLinkFor('dev')
    expect(build.attributes('href')).toBe('https://github.com/davidski/receipt-box')
  })

  it.each(['9f2c1ab', 'ABCDEF0', '1234567a', '0123456789abcdef0123456789abcdef01234567'])('prefixes commit hash %s with "build:" and says Build in the aria label', async (hash) => {
    const build = await versionLinkFor(hash)
    expect(build.text()).toBe(`build: ${hash}`)
    expect(build.attributes('aria-label')).toBe(`Build ${hash}, view source on GitHub`)
  })

  it.each(['v1.2.3', 'dev'])('shows bare version %s without the "build:" prefix', async (version) => {
    const build = await versionLinkFor(version)
    expect(build.text()).toBe(version)
    expect(build.attributes('aria-label')).toBe(`Version ${version}, view source on GitHub`)
  })

  it.each(['1234567', '20261130', '0123456789012345678901234567890123456789'])('treats all-digit %s as a version, not a hash', async (version) => {
    const build = await versionLinkFor(version)
    expect(build.text()).toBe(version)
    expect(build.attributes('aria-label')).toBe(`Version ${version}, view source on GitHub`)
  })

  it.each(['abcdef', '0123456789abcdef0123456789abcdef012345678', 'xyz1234'])('treats %s as a non-hash version', async (version) => {
    const build = await versionLinkFor(version)
    expect(build.text()).toBe(version)
    expect(build.attributes('aria-label')).toBe(`Version ${version}, view source on GitHub`)
  })
})

describe('App header Ask entry', () => {
  it.each([
    ['enabled', () => ({ enabled: true, sql: false }), true],
    ['disabled', () => ({ enabled: false, sql: false }), false],
    ['unavailable', () => { throw createError({ statusCode: 401 }) }, false]
  ])('shows Ask only when GET /api/ask is %s', async (_name, reply, shown) => {
    registerEndpoint('/api/ask', reply)
    clearNuxtData('ask-config')
    const nav = await navAt('/')
    await vi.waitFor(() => expect(nav.findAll('a').some(a => a.text() === 'Ask')).toBe(shown))
    if (shown) {
      const ask = nav.findAll('a').find(a => a.text() === 'Ask')!
      expect(ask.attributes('href')).toBe('/ask')
      expect(nav.findAll('a').map(a => a.text())).toEqual(['Receipts', 'Highlights', 'Ask', 'Recipes', 'Manage'])
    } else {
      expect(nav.findAll('a').map(a => a.text())).toEqual(['Receipts', 'Highlights', 'Recipes', 'Manage'])
    }
  })

  it('marks Ask active on /ask', async () => {
    registerEndpoint('/api/ask', () => ({ enabled: true, sql: false }))
    clearNuxtData('ask-config')
    const nav = await navAt('/ask')
    await vi.waitFor(() => expect(nav.findAll('a').find(a => a.text() === 'Ask')?.attributes('aria-current')).toBe('page'))
  })
})
