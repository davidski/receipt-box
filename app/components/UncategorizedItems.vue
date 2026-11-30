<script setup lang="ts">
import { maxCategorizeItems, type UncategorizedGroup } from '../../shared/utils/uncategorized-groups'

const props = defineProps<{ categories: string[] }>()
const emit = defineEmits<{ saved: [], count: [number] }>()

type GroupState = { category: string | null, source: 'match' | 'ai' | null, excluded: string[], busy: boolean, requested: boolean, suggesting: boolean, noSuggestion: boolean, error: string }

const { apiUrl } = useApi()
const { data, pending, error: loadError, refresh } = await useFetch<{ groups: UncategorizedGroup[], uncategorizedNames: number }>(apiUrl('/items/uncategorized'), { server: false })
const states = reactive<Record<string, GroupState>>({})
const pageSize = 10
const visibleCount = ref(pageSize)
const notice = ref('')
const groups = computed(() => data.value?.groups ?? [])
watch(data, value => { if (value) emit('count', value.uncategorizedNames) }, { immediate: true })
// Kept alive across tabs, so refetch on return: Edit history and Duplicates can rename or categorize names meanwhile.
// Picks survive for groups whose membership is unchanged, since state is keyed by membership.
let away = false
onDeactivated(() => { away = true })
onActivated(() => { if (away) void refresh() })
const visibleGroups = computed(() => groups.value.slice(0, visibleCount.value))

// Keyed by membership, so names that regroup after a save start fresh instead of inheriting a stale choice.
function keyOf(group: UncategorizedGroup) {
  return group.variants.map(variant => variant.name).join('\n')
}

watch(groups, (value) => {
  for (const group of value) {
    states[keyOf(group)] ??= { category: group.suggestion?.category ?? null, source: group.suggestion ? 'match' : null, excluded: [], busy: false, requested: Boolean(group.suggestion), suggesting: false, noSuggestion: false, error: '' }
  }
}, { immediate: true })

function errorMessage(error: any, fallback: string) {
  return error?.data?.statusMessage || error?.statusMessage || fallback
}

function selectedNames(group: UncategorizedGroup) {
  return group.variants.map(variant => variant.name).filter(name => !states[keyOf(group)]!.excluded.includes(name))
}

function toggleVariant(group: UncategorizedGroup, name: string, included: boolean | 'indeterminate') {
  const state = states[keyOf(group)]!
  state.excluded = included === true ? state.excluded.filter(excluded => excluded !== name) : [...state.excluded, name]
}

// Like the receipt editor: ask once per shown group, never overwrite a choice made meanwhile, and stay quiet when AI is unavailable.
async function suggest(group: UncategorizedGroup) {
  const state = states[keyOf(group)]!
  state.requested = true
  state.suggesting = true
  try {
    const { category, available } = await $fetch<{ category: string | null, available?: boolean }>(apiUrl('/categories/suggest'), { method: 'POST', body: { item: group.variants[0]!.name } })
    if (state.category) return
    if (category) Object.assign(state, { category, source: 'ai' })
    else state.noSuggestion = available !== false
  } catch {
    // No suggestion is shown; the category can still be chosen by hand.
  } finally {
    state.suggesting = false
  }
}

watch(visibleGroups, (value) => {
  for (const group of value) {
    const state = states[keyOf(group)]!
    if (!state.requested && !state.category) void suggest(group)
  }
}, { immediate: true })

async function save(group: UncategorizedGroup) {
  const state = states[keyOf(group)]!
  const items = selectedNames(group)
  state.busy = true
  state.error = ''
  notice.value = ''
  try {
    const { items: saved, skipped } = await $fetch<{ items: number, skipped: number }>(apiUrl('/items/categorize'), { method: 'POST', body: { items, category: state.category } })
    notice.value = saved
      ? `Set ${saved} ${saved === 1 ? 'name' : 'names'} to ${state.category}.${skipped ? ` ${skipped} already changed elsewhere and ${skipped === 1 ? 'was' : 'were'} skipped.` : ''}`
      : 'Nothing saved: those names were already categorized or renamed.'
    await refresh()
    emit('saved')
  } catch (error) {
    state.error = errorMessage(error, 'Could not save the category.')
  } finally {
    state.busy = false
  }
}
</script>

<template>
  <UCard class="mt-4.5 grid grid-cols-[3.375rem_1fr] gap-5 p-[clamp(1.375rem,4vw,2.125rem)] border border-line rounded-card bg-surface shadow-(--shadow) max-sm:grid-cols-1" :ui="{ body: 'contents' }">
    <div class="grid size-[3.125rem] place-items-center rounded-card text-heading text-accent-strong bg-accent-soft" aria-hidden="true"><UIcon name="i-lucide-tags" /></div>
    <div data-testid="uncategorized-items">
      <h2 class="text-heading">Categorize items</h2>
      <p class="max-w-[38.75rem] text-muted leading-[1.55]">Similar names are grouped, biggest first. Untick any item that doesn't belong, then choose a category for the whole group.</p>

      <UAlert v-if="notice" color="success" variant="soft" icon="i-lucide-circle-check" :description="notice" class="mt-4 rounded-card px-3 py-2.5 text-sm" />
      <UAlert v-if="loadError" color="error" variant="soft" icon="i-lucide-circle-alert" description="Could not load uncategorized items." class="mt-4 rounded-card px-3 py-2.5 text-sm">
        <template #actions><UButton type="button" label="Try again" color="neutral" variant="outline" size="sm" @click="refresh()" /></template>
      </UAlert>

      <div v-if="pending && !data" class="mt-4.5 flex min-h-[6.875rem] items-center gap-[0.5625rem] text-muted"><UIcon name="i-lucide-loader-circle" class="animate-spin [animation-duration:.9s] w-[1.25rem] h-[1.25rem] text-accent" /><span>Grouping item names…</span></div>
      <div v-else-if="data && !groups.length" class="mt-4.5 flex min-h-24 items-center gap-[0.8125rem] rounded-card p-4.5 text-muted border border-dashed border-line">
        <UIcon name="i-lucide-circle-check-big" class="w-[2rem] h-[2rem] text-accent" />
        <div><strong class="block">Every item has a category</strong></div>
      </div>
      <template v-else-if="data">
        <p class="mt-4.5 -mb-2 text-xs text-muted">{{ data.uncategorizedNames }} names without a category, in {{ groups.length }} groups.</p>
        <ul class="m-[1.25rem_0_0] grid list-none gap-4 p-0">
          <li v-for="group in visibleGroups" :key="group.id" data-testid="uncategorized-group" class="overflow-hidden border border-line rounded-card bg-surface">
            <div class="flex items-center justify-between gap-3.5 p-[0.9375rem_1.0625rem] bg-surface-muted">
              <strong>{{ group.variants.length === 1 ? group.id : `${group.variants.length} similar names` }}</strong>
              <UBadge :label="`${group.uses} entries`" color="neutral" variant="soft" />
            </div>
            <div v-if="group.variants.length > 1" class="grid gap-2 p-[0.75rem_1.0625rem] border-t border-line">
              <UCheckbox
                v-for="variant in group.variants"
                :key="variant.name"
                :model-value="!states[keyOf(group)]!.excluded.includes(variant.name)"
                :label="variant.name"
                :description="`${variant.uses} ${variant.uses === 1 ? 'entry' : 'entries'}`"
                @update:model-value="(value: boolean | 'indeterminate') => toggleVariant(group, variant.name, value)"
              />
            </div>
            <div class="p-[0.875rem_1.0625rem] border-t border-line">
              <UFormField label="Category" :help="states[keyOf(group)]!.source === 'match' ? `Suggested from “${group.suggestion?.from}”` : states[keyOf(group)]!.source === 'ai' ? 'Suggested by AI' : states[keyOf(group)]!.suggesting ? 'Suggesting…' : states[keyOf(group)]!.noSuggestion ? 'No suggestion found' : undefined" :error="states[keyOf(group)]!.error || (selectedNames(group).length > maxCategorizeItems ? `Untick names to save at most ${maxCategorizeItems} at once.` : undefined)">
                <!-- Save shares the input's row so the hint and error below never shift it. -->
                <div class="flex items-center gap-3 max-sm:flex-col max-sm:items-stretch">
                  <div class="min-w-0 flex-1">
                    <CategoryInput v-model="states[keyOf(group)]!.category" :aria-label="`Category for ${group.id}`" :items="props.categories" @change="states[keyOf(group)]!.source = null" />
                  </div>
                  <UButton type="button" :label="`Save ${selectedNames(group).length}`" icon="i-lucide-check" :loading="states[keyOf(group)]!.busy" :disabled="!states[keyOf(group)]!.category || !selectedNames(group).length || selectedNames(group).length > maxCategorizeItems" @click="save(group)" />
                </div>
              </UFormField>
            </div>
          </li>
        </ul>
        <UButton v-if="visibleGroups.length < groups.length" class="mt-4 w-full justify-center" type="button" :label="`Show ${pageSize} more`" icon="i-lucide-chevron-down" color="neutral" variant="outline" @click="visibleCount += pageSize" />
      </template>
    </div>
  </UCard>
</template>
