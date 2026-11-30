<script setup lang="ts">
type SummaryResponse = { enabled: false } | { enabled: true, summary: string | null }

const props = defineProps<{ period: string }>()
const storageKey = 'receipt-box:highlights-summary'
const { apiUrl } = useApi()

function readCache(): Record<string, string> {
  try {
    const parsed = JSON.parse(localStorage.getItem(storageKey) ?? '{}')
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

const cached = ref<string | null>(null)
watch(() => props.period, period => { cached.value = readCache()[period] ?? null }, { immediate: true })

const { data, pending, error } = useFetch<SummaryResponse>(apiUrl('/highlights/summary'), {
  key: computed(() => `highlights-summary-${props.period}`),
  query: computed(() => ({ period: props.period })),
  server: false,
  lazy: true
})

const fresh = computed(() => !pending.value && !error.value && data.value?.enabled ? data.value.summary : null)

watch(fresh, summary => {
  if (!summary) return
  cached.value = summary
  try {
    localStorage.setItem(storageKey, JSON.stringify({ ...readCache(), [props.period]: summary }))
  } catch {
    // Storage unavailable: the fresh summary still renders.
  }
}, { immediate: true })

const disabled = computed(() => data.value?.enabled === false)
</script>

<template>
  <div aria-live="polite">
    <div v-if="!disabled && (fresh || cached || pending)" class="-mt-8 mb-10 grid max-w-170 grid-cols-[1.25rem_minmax(0,1fr)] gap-x-3">
      <UIcon name="i-lucide-bot" class="mt-px size-5 text-accent-strong" aria-hidden="true" />
      <div class="min-w-0">
        <div class="mb-1 flex flex-wrap items-center gap-2 text-xs font-medium text-muted">
          AI summary
          <UBadge v-if="!fresh && cached" color="neutral" variant="subtle" size="sm">{{ pending ? 'Cached · updating…' : 'Cached' }}</UBadge>
        </div>
        <p v-if="fresh || cached" class="m-0 text-pretty wrap-anywhere" :class="{ 'text-muted': !fresh }">{{ fresh || cached }}</p>
        <p v-else class="m-0 flex items-center gap-2 text-sm text-muted">
          <UIcon name="i-lucide-loader-circle" class="size-4 motion-safe:animate-spin" aria-hidden="true" />
          Summarizing recent spending…
        </p>
      </div>
    </div>
  </div>
</template>
