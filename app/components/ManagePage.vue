<script setup lang="ts">
import { storeNameKey } from '../../shared/utils/store-name'
import { entryCsv, entryExportHeaders, entryValues } from '../utils/csv-export'
import { canonicalRecord, cleanHeader } from '../utils/import-record'

type Entry = {
  purchasedOn: string
  item: string
  category: string | null
  location: string
  size: string | null
  unit: string | null
  price: string
  costPerUnit: string | null
  saleItem: boolean
  nonGrocery: boolean
  notes: string | null
}

type ImportResult = { imported: number, skipped: number, errors: string[] }
type Store = { id: string, name: string, uses: number }
type ManagedCategory = { id: string, name: string, itemCount: number, entryCount: number }
type ItemVariant = { name: string, uses: number, lastUsed: string, category?: string | null }
type ItemDuplicateGroup = { id: string, variants: ItemVariant[], preferredTarget: string, reasons: string[] }
type ItemReview = { items: ItemVariant[], groups: ItemDuplicateGroup[], hiddenGroups: ItemDuplicateGroup[] }
type DimensionVariant = { size: string | null, unit: string | null, uses: number }

const { apiUrl } = useApi()
const route = useRoute()
const file = ref<File | null>(null)
const importing = ref(false)
const exporting = ref<'csv' | 'xlsx' | null>(null)
type ManageSection = 'stores' | 'categories' | 'items' | 'mealie' | 'transfer' | 'preferences' | 'maintenance'
const activeSection = computed<ManageSection>(() => {
  switch (String(route.params.section || 'stores')) {
    case 'items': return 'items'
    case 'categories': return 'categories'
    case 'mealie': return 'mealie'
    case 'import-export':
    case 'transfer': return 'transfer'
    case 'preferences': return 'preferences'
    case 'maintenance': return 'maintenance'
    default: return 'stores'
  }
})
type ItemTab = 'categorize' | 'duplicates' | 'history'
// The Items tab lives in the query so a tab can be linked and survives reload; Categorize is the default because it holds the backlog.
const itemTab = computed<ItemTab>({
  get: () => route.query.tab === 'duplicates' || route.query.tab === 'history' ? route.query.tab : 'categorize',
  set: tab => void navigateTo({ query: { ...route.query, tab: tab === 'categorize' ? undefined : tab } }, { replace: true })
})
const uncategorizedCount = ref<number | null>(null)
const itemTabs = computed(() => [
  { label: 'Categorize', value: 'categorize', badge: uncategorizedCount.value ?? undefined },
  { label: 'Duplicates', value: 'duplicates', badge: duplicateItems.value?.groups.length ?? undefined },
  { label: 'Edit history', value: 'history' }
])
const result = ref<{ imported: number, skipped: number, errors: string[] } | null>(null)
const errorMessage = ref('')
const { data: stores, refresh: refreshStores } = await useFetch<Store[]>(apiUrl('/stores'))
const { data: mealieStatus } = await useFetch<{ configured: boolean }>(apiUrl('/mealie/status'))
// Without Mealie the section does not exist, so its address redirects like any other unknown section.
if (activeSection.value === 'mealie' && mealieStatus.value?.configured === false) await navigateTo({ path: '/data/stores', query: route.query }, { replace: true })
const {
  data: categories,
  status: categoriesStatus,
  error: categoriesLoadError,
  refresh: refreshCategories,
  execute: loadCategories
} = await useFetch<ManagedCategory[]>(apiUrl('/categories/manage'), { immediate: false, server: false })
const {
  data: duplicateItems,
  pending: duplicateItemsPending,
  error: duplicateItemsLoadError,
  status: duplicateItemsStatus,
  execute: loadDuplicateItems,
  refresh: refreshDuplicateItems
} = await useFetch<ItemReview>(apiUrl('/items/duplicates'), { immediate: false, server: false })
const newStoreName = ref('')
const editingStoreId = ref<string | null>(null)
const editingStoreName = ref('')
const storeBusy = ref(false)
const storeError = ref('')
const storeNotice = ref('')
const newCategoryName = ref('')
const categoryAdding = ref(false)
const editingCategoryId = ref<string | null>(null)
const editingCategoryName = ref('')
const categoryMergeSelection = reactive<Record<string, string | undefined>>({})
// "Merge into…" acts on pick, so its trigger looks like the Rename and Delete ghost buttons beside it, not a form field.
// Design doc: Buttons and borders, action pickers.
// Field spacing recipe from the design doc (Inputs, Field spacing); Manage forms keep a muted bold label.
const fieldSpacing = { container: 'mt-1.5 grid gap-2', help: 'mt-0', error: 'mt-0' }
const manageField = { ...fieldSpacing, label: 'font-bold text-muted' }
const mergeTriggerUi = { base: 'touch-target w-auto max-w-full rounded-control border-0 px-2.5 py-1.5 text-sm md:text-sm', placeholder: 'text-ink', leadingIcon: 'text-ink', trailingIcon: 'text-ink', content: 'w-60' }
const categoryBusyId = ref<string | null>(null)
const categoryError = ref('')
const itemTargets = reactive<Record<string, string>>({})
const itemMergeBusy = ref<string | null>(null)
const itemMergeError = ref('')
const itemMergeNotice = ref('')
const itemReviewBusy = ref<string | null>(null)
const showHiddenItemGroups = ref(false)
const renameItemSource = ref('')
const renameItemTarget = ref('')
const renameItemCategory = ref<string | null>(null)
const originalItemCategory = ref<string | null>(null)
const itemRenameBusy = ref(false)
const itemDimensions = ref<DimensionVariant[]>([])
const itemDimensionsPending = ref(false)
const editPackageDetails = ref(false)
const dimensionScope = ref('')
const dimensionVariant = ref('')
const replacementSize = ref('')
const replacementUnit = ref('')
const visibleItemGroupCount = ref(30)
const resetConfirmation = ref('')
const resetConfirming = ref(false)
const resetBusy = ref(false)
const resetError = ref('')
const resetComplete = ref(false)
// Anything but a confirmed Mealie connection (including a failed status read) gets the not-configured wording.
const resetDescription = computed(() => mealieStatus.value?.configured === true
  ? 'Permanently delete your receipts, purchases, stores, categories, saved recipes, and Mealie food mappings. This can\'t be undone. Your preferences and the food list synced from Mealie are kept.'
  : 'Permanently delete your receipts, purchases, stores, categories, and saved recipes. This can\'t be undone. Your preferences are kept.')
const { enabled: backfillPromptsEnabled, loaded: backfillPromptsLoaded, error: backfillPromptsError, load: loadBackfillPrompts, save: saveBackfillPrompts } = useBackfillPromptPreference()
const pendingConfirmation = ref<{ title: string, description: string, confirmLabel: string, confirmColor: 'primary' | 'error' | 'warning', action: () => Promise<void> } | null>(null)
const confirmationBusy = ref(false)
type ConflictFood = { id: string, name: string | null, active: boolean }
type ConflictChoices = { category?: string, foodResolution?: string | null }
const clearFoodChoice = 'clear'
const itemConflict = ref<{ target: string, categories: string[], foods: ConflictFood[], choices: ConflictChoices, retry: (choices: ConflictChoices) => Promise<void> } | null>(null)
const conflictCategory = ref<string>()
const conflictFood = ref<string>()
const conflictFoodOptions = computed(() => [
  ...(itemConflict.value?.foods || []).map(food => ({ label: `${food.name ?? 'Food no longer in Mealie'}${food.active ? '' : ' (inactive)'}`, value: food.id })),
  { label: 'Clear the food mapping', value: clearFoodChoice }
])
const itemConflictTitle = computed(() => {
  if (!itemConflict.value?.foods.length) return 'Choose a category'
  return itemConflict.value.categories.length ? 'Choose a category and food' : 'Choose a food'
})
const itemConflictUnresolved = computed(() => Boolean((itemConflict.value?.categories.length && !conflictCategory.value) || (itemConflict.value?.foods.length && !conflictFood.value)))

function offerConflictResolution(error: any, target: string, choices: ConflictChoices, retry: (choices: ConflictChoices) => Promise<void>) {
  const categories = error?.data?.data?.categories ?? []
  const foods = error?.data?.data?.foods ?? []
  if (!Array.isArray(categories) || !Array.isArray(foods) || !(categories.length || foods.length) || !categories.every(value => typeof value === 'string')) return false
  conflictCategory.value = undefined
  conflictFood.value = undefined
  itemConflict.value = { target, categories, foods, choices, retry }
  return true
}

async function resolveItemConflict() {
  if (!itemConflict.value || itemConflictUnresolved.value) return
  const { retry, choices } = itemConflict.value
  const resolved = {
    ...choices,
    ...(conflictCategory.value ? { category: conflictCategory.value } : {}),
    ...(conflictFood.value ? { foodResolution: conflictFood.value === clearFoodChoice ? null : conflictFood.value } : {})
  }
  itemConflict.value = null
  await retry(resolved)
}
const visibleDuplicateItemGroups = computed(() => (duplicateItems.value?.groups || []).slice(0, visibleItemGroupCount.value))
const displayedHiddenItemGroups = computed(() => showHiddenItemGroups.value ? (duplicateItems.value?.hiddenGroups || []) : [])
const renameItemOptions = computed(() => (duplicateItems.value?.items || []).map(item => ({
  label: item.name,
  description: `${item.uses} ${item.uses === 1 ? 'entry' : 'entries'}`,
  value: item.name
})))
const selectedItemUses = computed(() => duplicateItems.value?.items.find(item => item.name === renameItemSource.value)?.uses || 0)
const dimensionScopeOptions = computed(() => [
  { label: 'One existing package variant', description: 'Update only entries with a specific quantity and unit.', value: 'variant' },
  { label: 'Any missing package detail', description: `${missingDimensionUses.value} matching ${missingDimensionUses.value === 1 ? 'entry' : 'entries'}`, value: 'missing' },
  { label: 'All entries for this item', description: `${selectedItemUses.value} matching ${selectedItemUses.value === 1 ? 'entry' : 'entries'}`, value: 'all' }
])
const dimensionVariantOptions = computed(() => itemDimensions.value.map((variant, index) => ({
    label: packageVariantLabel(variant),
    description: `${variant.uses} ${variant.uses === 1 ? 'entry' : 'entries'}`,
    value: `variant:${index}`
  })))
const missingDimensionUses = computed(() => itemDimensions.value.filter(variant => variant.size === null || variant.unit === null).reduce((total, variant) => total + variant.uses, 0))
const selectedDimensionVariant = computed(() => {
  if (!dimensionVariant.value.startsWith('variant:')) return null
  return itemDimensions.value[Number(dimensionVariant.value.slice(8))] || null
})
const packageUpdateCount = computed(() => {
  if (dimensionScope.value === 'all') return selectedItemUses.value
  if (dimensionScope.value === 'missing') return missingDimensionUses.value
  if (dimensionScope.value === 'variant') return selectedDimensionVariant.value?.uses || 0
  return 0
})
const nameWillChange = computed(() => Boolean(renameItemSource.value && renameItemTarget.value.trim() !== renameItemSource.value))
const categoryWillChange = computed(() => renameItemCategory.value !== originalItemCategory.value)
const packageWillChange = computed(() => editPackageDetails.value && Boolean(dimensionScope.value && Number(replacementSize.value) > 0 && replacementUnit.value.trim() && packageUpdateCount.value))
const itemEditButtonLabel = computed(() => {
  if (nameWillChange.value && categoryWillChange.value && packageWillChange.value) return 'Apply item changes'
  if (nameWillChange.value && categoryWillChange.value) return `Rename and recategorize ${selectedItemUses.value} ${selectedItemUses.value === 1 ? 'entry' : 'entries'}`
  if (categoryWillChange.value && packageWillChange.value) return 'Update category and package details'
  if (categoryWillChange.value) return `Update category for ${selectedItemUses.value} ${selectedItemUses.value === 1 ? 'entry' : 'entries'}`
  if (nameWillChange.value && packageWillChange.value) return `Rename ${selectedItemUses.value} and update ${packageUpdateCount.value} entries`
  if (nameWillChange.value) return `Rename ${selectedItemUses.value} ${selectedItemUses.value === 1 ? 'entry' : 'entries'}`
  if (packageWillChange.value) return `Update ${packageUpdateCount.value} ${packageUpdateCount.value === 1 ? 'entry' : 'entries'}`
  return 'Update item history'
})

function packageVariantLabel(variant: DimensionVariant) {
  if (variant.size === null && variant.unit === null) return 'Package details missing'
  if (variant.size === null) return `Quantity missing · ${variant.unit}`
  if (variant.unit === null) return `${Number(variant.size).toLocaleString()} · unit missing`
  return `${Number(variant.size).toLocaleString()} ${variant.unit}`
}

watch(duplicateItems, (value) => {
  for (const group of value?.groups || []) {
    if (!group.variants.some(variant => variant.name === itemTargets[group.id])) {
      itemTargets[group.id] = group.preferredTarget
    }
  }
}, { immediate: true })

watch([activeSection, itemTab], ([section, tab]) => {
  if (['categories', 'items'].includes(section) && categoriesStatus.value === 'idle') {
    void loadCategories()
  }
  // Edit history picks from the same item list the duplicate check returns.
  if (section === 'items' && tab !== 'categorize' && duplicateItemsStatus.value === 'idle') {
    void loadDuplicateItems()
  }
}, { immediate: true })

onMounted(() => { void loadBackfillPrompts() })

function storeErrorMessage(error: any, fallback: string) {
  return error?.data?.statusMessage || error?.statusMessage || error?.message || fallback
}

function categoryTargetOptions(source: ManagedCategory) {
  return (categories.value || []).filter(category => category.id !== source.id).map(category => ({
    label: category.name,
    value: category.id
  }))
}

function startCategoryEdit(category: ManagedCategory) {
  editingCategoryId.value = category.id
  editingCategoryName.value = category.name
  categoryError.value = ''
}

async function saveCategory(category: ManagedCategory) {
  const name = editingCategoryName.value.trim()
  if (!name) return
  categoryBusyId.value = category.id
  categoryError.value = ''
  try {
    await $fetch(apiUrl(`/categories/${category.id}`), { method: 'PATCH', body: { name } })
    editingCategoryId.value = null
    await refreshCategories()
  } catch (error: any) {
    categoryError.value = storeErrorMessage(error, 'Could not rename the category')
  } finally {
    categoryBusyId.value = null
  }
}

async function handleCategoryMergeSelect(source: ManagedCategory, targetId: string) {
  requestCategoryMerge(source, targetId)
  await nextTick()
  categoryMergeSelection[source.id] = undefined
}

function requestCategoryMerge(source: ManagedCategory, targetId: string) {
  const target = categories.value?.find(category => category.id === targetId)
  if (!target) return
  requestConfirmation({
    title: 'Merge categories?',
    description: `Merge “${source.name}” into “${target.name}”? This will update ${source.itemCount} ${source.itemCount === 1 ? 'item' : 'items'} and ${source.entryCount} unique purchase ${source.entryCount === 1 ? 'entry' : 'entries'} to use ${target.name}.`,
    confirmLabel: 'Merge categories',
    confirmColor: 'warning',
    action: async () => {
      categoryBusyId.value = source.id
      categoryError.value = ''
      try {
        await $fetch(apiUrl('/categories/merge'), { method: 'POST', body: { sourceId: source.id, targetId: target.id } })
        await refreshCategories()
      } catch (error: any) {
        categoryError.value = storeErrorMessage(error, 'Could not merge the categories')
      } finally {
        categoryBusyId.value = null
      }
    }
  })
}

function requestCategoryDelete(category: ManagedCategory) {
  requestConfirmation({
    title: 'Delete category?',
    description: `Delete “${category.name}”? This will remove it from ${category.itemCount} ${category.itemCount === 1 ? 'item' : 'items'} and ${category.entryCount} unique purchase ${category.entryCount === 1 ? 'entry' : 'entries'}, leaving those purchases Uncategorized.`,
    confirmLabel: 'Delete category',
    confirmColor: 'error',
    action: async () => {
      categoryBusyId.value = category.id
      categoryError.value = ''
      try {
        await $fetch(apiUrl(`/categories/${category.id}`), { method: 'DELETE' })
        await refreshCategories()
      } catch (error: any) {
        categoryError.value = storeErrorMessage(error, 'Could not delete the category')
      } finally {
        categoryBusyId.value = null
      }
    }
  })
}

async function addStore() {
  const name = newStoreName.value.trim()
  if (!name) return
  storeBusy.value = true
  storeError.value = ''
  try {
    await $fetch(apiUrl('/stores'), { method: 'POST', body: { name } })
    newStoreName.value = ''
    await refreshStores()
  } catch (error: any) {
    storeError.value = storeErrorMessage(error, 'Could not add the store')
  } finally {
    storeBusy.value = false
  }
}

async function addCategory() {
  const name = newCategoryName.value.trim()
  if (!name) return
  categoryAdding.value = true
  categoryError.value = ''
  try {
    await $fetch(apiUrl('/categories'), { method: 'POST', body: { name } })
    newCategoryName.value = ''
    await refreshCategories()
  } catch (error: any) {
    categoryError.value = storeErrorMessage(error, 'Could not add the category')
  } finally {
    categoryAdding.value = false
  }
}

function startStoreEdit(store: Store) {
  editingStoreId.value = store.id
  editingStoreName.value = store.name
  storeError.value = ''
}

function cancelStoreEdit() {
  editingStoreId.value = null
  editingStoreName.value = ''
}

function storeMergeTarget(store: Store) {
  const key = storeNameKey(editingStoreName.value)
  return (stores.value || []).find(candidate => candidate.id !== store.id && storeNameKey(candidate.name) === key) || null
}

function requestConfirmation(confirmation: NonNullable<typeof pendingConfirmation.value>) {
  pendingConfirmation.value = confirmation
}

async function confirmPendingAction() {
  const confirmation = pendingConfirmation.value
  if (!confirmation || confirmationBusy.value) return
  confirmationBusy.value = true
  try {
    await confirmation.action()
  } finally {
    confirmationBusy.value = false
    pendingConfirmation.value = null
  }
}

async function saveStore(store: Store) {
  const name = editingStoreName.value.trim()
  if (!name) return
  storeError.value = ''
  storeNotice.value = ''
  const mergeTarget = storeMergeTarget(store)
  if (mergeTarget) {
    requestConfirmation({
      title: 'Merge stores?',
      description: `Merge “${store.name}” into “${mergeTarget.name}”? Receipts from the same dates will be combined and all line items will be kept.`,
      confirmLabel: 'Merge stores',
      confirmColor: 'warning',
      action: () => saveStoreConfirmed(store, name)
    })
    return
  }
  return saveStoreConfirmed(store, name)
}

async function saveStoreConfirmed(store: Store, name: string) {
  storeBusy.value = true
  try {
    const saved = await $fetch<{ name: string, merged: boolean }>(apiUrl(`/stores/${store.id}`), { method: 'PATCH', body: { name } })
    storeNotice.value = saved.merged
      ? `${store.name} was merged into ${saved.name}. Receipts from matching dates were combined.`
      : `${store.name} was renamed to ${saved.name}.`
    cancelStoreEdit()
    await refreshStores()
  } catch (error: any) {
    storeError.value = storeErrorMessage(error, 'Could not rename the store')
  } finally {
    storeBusy.value = false
  }
}

async function deleteStore(store: Store) {
  if (store.uses > 0) return
  requestConfirmation({
    title: 'Delete store?',
    description: `Delete “${store.name}” from the store list? This cannot be undone.`,
    confirmLabel: 'Delete store',
    confirmColor: 'error',
    action: () => deleteStoreConfirmed(store)
  })
}

async function deleteStoreConfirmed(store: Store) {
  storeBusy.value = true
  storeError.value = ''
  try {
    await $fetch(apiUrl(`/stores/${store.id}`), { method: 'DELETE' })
    await refreshStores()
  } catch (error: any) {
    storeError.value = storeErrorMessage(error, 'Could not delete the store')
  } finally {
    storeBusy.value = false
  }
}

async function mergeItemGroup(group: ItemDuplicateGroup) {
  const target = itemTargets[group.id]
  const sources = group.variants.map(variant => variant.name).filter(name => name !== target)
  if (!target || !sources.length) return
  const affectedEntries = group.variants
    .filter(variant => sources.includes(variant.name))
    .reduce((total, variant) => total + variant.uses, 0)
  requestConfirmation({
    title: 'Merge item variants?',
    description: `Merge ${sources.map(source => `“${source}”`).join(', ')} into “${target}”? This will rename ${affectedEntries} historical ${affectedEntries === 1 ? 'entry' : 'entries'}.`,
    confirmLabel: 'Merge variants',
    confirmColor: 'warning',
    action: () => mergeItemGroupConfirmed(group, target, sources)
  })
}

async function mergeItemGroupConfirmed(group: ItemDuplicateGroup, target: string, sources: string[], choices: ConflictChoices = {}) {

  itemMergeBusy.value = group.id
  itemMergeError.value = ''
  itemMergeNotice.value = ''
  try {
    const result = await $fetch<{ target: string, mergedNames: number, mergedEntries: number }>(apiUrl('/items/merge'), {
      method: 'POST',
      body: { target, sources, ...choices }
    })
    itemMergeNotice.value = `${result.mergedNames} ${result.mergedNames === 1 ? 'variant was' : 'variants were'} merged into ${result.target}, updating ${result.mergedEntries} historical ${result.mergedEntries === 1 ? 'entry' : 'entries'}.`
    await refreshDuplicateItems()
  } catch (error: any) {
    if (offerConflictResolution(error, target, choices, resolved => mergeItemGroupConfirmed(group, target, sources, resolved))) return
    itemMergeError.value = storeErrorMessage(error, 'Could not merge the item variants')
  } finally {
    itemMergeBusy.value = null
  }
}

async function setItemGroupHidden(group: ItemDuplicateGroup, hidden: boolean) {
  itemReviewBusy.value = group.id
  itemMergeError.value = ''
  itemMergeNotice.value = ''
  try {
    await $fetch(apiUrl('/items/duplicates'), { method: 'PATCH', body: { id: group.id, hidden } })
    itemMergeNotice.value = hidden ? 'The merge suggestion was hidden.' : 'The merge suggestion was restored.'
    await refreshDuplicateItems()
  } catch (error: any) {
    itemMergeError.value = storeErrorMessage(error, hidden ? 'Could not hide the suggestion' : 'Could not restore the suggestion')
  } finally {
    itemReviewBusy.value = null
  }
}

watch(renameItemSource, async (source) => {
  renameItemTarget.value = source
  const item = duplicateItems.value?.items.find(candidate => candidate.name === source)
  originalItemCategory.value = item?.category ?? null
  renameItemCategory.value = originalItemCategory.value
  itemDimensions.value = []
  editPackageDetails.value = false
  dimensionScope.value = ''
  dimensionVariant.value = ''
  replacementSize.value = ''
  replacementUnit.value = ''
  if (!source) return
  itemDimensionsPending.value = true
  try {
    itemDimensions.value = await $fetch<DimensionVariant[]>(apiUrl('/items/dimensions'), { query: { item: source } })
  } catch (error: any) {
    itemMergeError.value = storeErrorMessage(error, 'Could not load package details for this item')
  } finally {
    itemDimensionsPending.value = false
  }
})

watch(selectedDimensionVariant, (variant) => {
  if (!variant) return
  replacementSize.value = variant.size ?? ''
  replacementUnit.value = variant.unit ?? ''
})

async function renameItem() {
  const source = renameItemSource.value
  const target = renameItemTarget.value.trim()
  if (!source || !target || (!nameWillChange.value && !categoryWillChange.value && !packageWillChange.value)) return
  const uses = duplicateItems.value?.items.find(item => item.name === source)?.uses || 0
  const changes = [
    nameWillChange.value ? `rename all ${uses} ${uses === 1 ? 'instance' : 'instances'} of “${source}” to “${target}”` : '',
    categoryWillChange.value ? `set the category for all purchases of “${target}” to “${renameItemCategory.value || 'Uncategorized'}”` : '',
    packageWillChange.value ? `change ${packageUpdateCount.value} matching ${packageUpdateCount.value === 1 ? 'entry' : 'entries'} to ${replacementSize.value} ${replacementUnit.value.trim()}` : ''
  ].filter(Boolean).join(' and ')
  requestConfirmation({
    title: 'Apply item changes?',
    description: `This will ${changes}. This cannot be undone.`,
    confirmLabel: 'Apply changes',
    confirmColor: 'warning',
    action: () => renameItemConfirmed(source, target)
  })
}

async function renameItemConfirmed(source: string, target: string, choices: ConflictChoices = {}) {
  itemRenameBusy.value = true
  itemMergeError.value = ''
  itemMergeNotice.value = ''
  try {
    const variant = selectedDimensionVariant.value
    const dimensions = packageWillChange.value ? {
      scope: dimensionScope.value,
      matchSize: variant?.size === null ? null : variant?.size,
      matchUnit: variant?.unit ?? null,
      size: replacementSize.value,
      unit: replacementUnit.value
    } : undefined
    const categoryChange = choices.category === undefined ? (categoryWillChange.value ? renameItemCategory.value : undefined) : choices.category
    const result = await $fetch<{ target: string, renamedEntries: number, updatedEntries: number }>(apiUrl('/items/rename'), {
      method: 'PATCH', body: { source, target, dimensions, ...(categoryChange === undefined ? {} : { category: categoryChange }), ...(choices.foodResolution === undefined ? {} : { foodResolution: choices.foodResolution }) }
    })
    itemMergeNotice.value = [
      result.renamedEntries ? `${result.renamedEntries} ${result.renamedEntries === 1 ? 'entry was' : 'entries were'} renamed to ${result.target}` : '',
      categoryChange !== undefined ? `Category for ${result.target} was set to ${categoryChange || 'Uncategorized'} for all item history` : '',
      result.updatedEntries ? `${result.updatedEntries} ${result.updatedEntries === 1 ? 'entry was' : 'entries were'} updated to ${replacementSize.value} ${replacementUnit.value.trim()}` : ''
    ].filter(Boolean).join('; ') + '.'
    renameItemSource.value = ''
    renameItemTarget.value = ''
    await refreshDuplicateItems()
    if (categoryChange !== undefined) await refreshCategories()
  } catch (error: any) {
    if (offerConflictResolution(error, target, choices, resolved => renameItemConfirmed(source, target, resolved))) return
    itemMergeError.value = storeErrorMessage(error, 'Could not rename the item')
  } finally {
    itemRenameBusy.value = false
  }
}

function beginDatabaseReset() {
  resetConfirmation.value = ''
  resetError.value = ''
  resetComplete.value = false
  resetConfirming.value = true
}

function cancelDatabaseReset() {
  resetConfirmation.value = ''
  resetError.value = ''
  resetConfirming.value = false
}

async function resetDatabase() {
  if (resetConfirmation.value !== 'RESET') return
  resetBusy.value = true
  resetError.value = ''
  resetComplete.value = false
  try {
    await $fetch(apiUrl('/maintenance/reset'), {
      method: 'POST',
      body: { confirmation: resetConfirmation.value }
    })
    resetConfirmation.value = ''
    resetConfirming.value = false
    resetComplete.value = true
    await refreshStores()
  } catch (error: any) {
    resetError.value = storeErrorMessage(error, 'Could not reset the database')
  } finally {
    resetBusy.value = false
  }
}

function selectFile(event: Event) {
  file.value = (event.target as HTMLInputElement).files?.[0] || null
  result.value = null
  errorMessage.value = ''
}

async function importFile() {
  if (!file.value) return
  importing.value = true
  errorMessage.value = ''
  result.value = null
  try {
    const records = await parseImportFile(file.value)
    const aggregate = { imported: 0, skipped: 0, errors: [] as string[] }
    for (let offset = 0; offset < records.length; offset += 500) {
      const response = await $fetch<ImportResult>(apiUrl('/import'), {
        method: 'POST',
        body: { records: records.slice(offset, offset + 500) }
      })
      aggregate.imported += response.imported
      aggregate.skipped += response.skipped
      aggregate.errors.push(...response.errors)
    }
    result.value = aggregate
  } catch (error: any) {
    errorMessage.value = error?.data?.statusMessage || error?.message || 'Import failed'
  } finally {
    importing.value = false
  }
}

async function parseImportFile(source: File) {
  if (source.size > 25 * 1024 * 1024) throw new Error('File must be smaller than 25 MB')
  const extension = source.name.split('.').pop()?.toLowerCase()
  if (extension === 'csv') {
    const { parse } = await import('csv-parse/browser/esm/sync')
    const records = parse(await source.text(), { columns: true, skip_empty_lines: true, bom: true, trim: true }) as Record<string, unknown>[]
    return records.map(canonicalRecord)
  }
  if (extension !== 'xlsx') throw new Error('Only CSV and XLSX files are supported')

  const { default: ExcelJS } = await import('exceljs')
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(await source.arrayBuffer())
  const worksheet = workbook.worksheets.find((candidate) => {
    const headers = (candidate.getRow(1).values as unknown[]).slice(1).map(cleanHeader)
    return headers.includes('item') && headers.includes('price')
  })
  if (!worksheet) throw new Error('No sheet with Item and Price columns was found')

  const headers = (worksheet.getRow(1).values as unknown[]).slice(1).map(value => String(value ?? ''))
  const records: Record<string, unknown>[] = []
  worksheet.eachRow((row, rowNumber) => {
    if (rowNumber === 1) return
    const values = (row.values as unknown[]).slice(1)
    if (!values.some(value => value !== null && value !== undefined && value !== '')) return
    records.push(canonicalRecord(Object.fromEntries(headers.map((header, index) => [header, values[index]]))))
  })
  return records
}

async function fetchAllEntries() {
  const entries: Entry[] = []
  let total = 1
  while (entries.length < total) {
    const response = await $fetch<{ entries: Entry[], total: number }>(apiUrl('/entries'), {
      query: { limit: 5000, offset: entries.length }
    })
    entries.push(...response.entries)
    total = response.total
    if (!response.entries.length) break
  }
  return entries.reverse()
}

function download(blob: Blob, extension: string, basename = `receipt-box-${new Date().toISOString().slice(0, 10)}`) {
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = `${basename}.${extension}`
  anchor.click()
  URL.revokeObjectURL(url)
}

function downloadCsvTemplate() {
  download(new Blob([entryCsv([])], { type: 'text/csv;charset=utf-8' }), 'csv', 'receipt-box-template')
}

async function exportCsv() {
  exporting.value = 'csv'
  errorMessage.value = ''
  try {
    const entries = await fetchAllEntries()
    const content = entryCsv(entries.map(entryValues))
    download(new Blob([content], { type: 'text/csv;charset=utf-8' }), 'csv')
  } catch (error: any) {
    errorMessage.value = error?.data?.statusMessage || error?.message || 'Export failed'
  } finally {
    exporting.value = null
  }
}

async function exportXlsx() {
  exporting.value = 'xlsx'
  errorMessage.value = ''
  try {
    const entries = await fetchAllEntries()
    const { default: ExcelJS } = await import('exceljs')
    const workbook = new ExcelJS.Workbook()
    workbook.creator = 'Receipt Box'
    const sheet = workbook.addWorksheet('Purchases', { views: [{ state: 'frozen', ySplit: 1 }] })
    sheet.addRow(entryExportHeaders)
    for (const entry of entries) {
      const values = entryValues(entry)
      values[0] = parseCalendarDate(entry.purchasedOn) || entry.purchasedOn
      sheet.addRow(values)
    }
    sheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } }
    sheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F5369' } }
    sheet.autoFilter = { from: 'A1', to: 'L1' }
    sheet.columns = [
      { width: 15 }, { width: 34 }, { width: 22 }, { width: 20 }, { width: 15 }, { width: 15 },
      { width: 12 }, { width: 18 }, { width: 20 }, { width: 12 }, { width: 14 }, { width: 38 }
    ]
    sheet.getColumn(1).numFmt = 'yyyy-mm-dd'
    sheet.getColumn(7).numFmt = '$0.00'
    sheet.getColumn(8).numFmt = '$0.0000'
    download(new Blob([await workbook.xlsx.writeBuffer()], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), 'xlsx')
  } catch (error: any) {
    errorMessage.value = error?.data?.statusMessage || error?.message || 'Export failed'
  } finally {
    exporting.value = null
  }
}
</script>

<template>
  <div class="mx-auto w-full max-w-300">
    <header class="page-heading my-[0.9375rem] mb-8">
      <h1 class="leading-[1.04] text-display">Manage Receipt Box</h1>
    </header>

    <nav class="inline-flex gap-[0.3125rem] rounded-card p-[0.3125rem] shadow-(--shadow) bg-surface border border-line max-sm:grid max-sm:w-full max-sm:grid-cols-1 max-sm:*:justify-center [&_[aria-current='page']]:pointer-events-none" aria-label="Receipt Box management sections">
      <UButton
        to="/data/stores"
        label="Stores"
        icon="i-lucide-store"
        size="lg"
        :variant="activeSection === 'stores' ? 'soft' : 'ghost'"
        :color="activeSection === 'stores' ? 'primary' : 'neutral'"
        :aria-current="activeSection === 'stores' ? 'page' : undefined"
      />
      <UButton
        to="/data/categories"
        label="Categories"
        icon="i-lucide-tags"
        size="lg"
        :variant="activeSection === 'categories' ? 'soft' : 'ghost'"
        :color="activeSection === 'categories' ? 'primary' : 'neutral'"
        :aria-current="activeSection === 'categories' ? 'page' : undefined"
      />
      <UButton
        to="/data/items"
        label="Items"
        icon="i-lucide-package-search"
        size="lg"
        :variant="activeSection === 'items' ? 'soft' : 'ghost'"
        :color="activeSection === 'items' ? 'primary' : 'neutral'"
        :aria-current="activeSection === 'items' ? 'page' : undefined"
      />
      <UButton
        v-if="mealieStatus?.configured"
        to="/data/mealie"
        label="Mealie"
        icon="i-brand-mealie"
        size="lg"
        :variant="activeSection === 'mealie' ? 'soft' : 'ghost'"
        :color="activeSection === 'mealie' ? 'primary' : 'neutral'"
        :aria-current="activeSection === 'mealie' ? 'page' : undefined"
      />
      <UButton
        to="/data/import-export"
        label="Import & export"
        icon="i-lucide-arrow-left-right"
        size="lg"
        :variant="activeSection === 'transfer' ? 'soft' : 'ghost'"
        :color="activeSection === 'transfer' ? 'primary' : 'neutral'"
        :aria-current="activeSection === 'transfer' ? 'page' : undefined"
      />
      <UButton
        to="/data/preferences"
        label="Preferences"
        icon="i-lucide-sliders-horizontal"
        size="lg"
        :variant="activeSection === 'preferences' ? 'soft' : 'ghost'"
        :color="activeSection === 'preferences' ? 'primary' : 'neutral'"
        :aria-current="activeSection === 'preferences' ? 'page' : undefined"
      />
      <UButton
        to="/data/maintenance"
        label="Maintenance"
        icon="i-lucide-wrench"
        size="lg"
        :variant="activeSection === 'maintenance' ? 'soft' : 'ghost'"
        :color="activeSection === 'maintenance' ? 'primary' : 'neutral'"
        :aria-current="activeSection === 'maintenance' ? 'page' : undefined"
      />
    </nav>

    <UCard v-if="activeSection === 'stores'" class="mt-4.5 grid grid-cols-[3.375rem_1fr] gap-5 p-[clamp(1.375rem,4vw,2.125rem)] border border-line rounded-card bg-surface shadow-(--shadow) max-sm:grid-cols-1" :ui="{ body: 'contents' }">
      <div class="grid size-[3.125rem] place-items-center rounded-card text-heading text-accent-strong bg-accent-soft" aria-hidden="true"><UIcon name="i-lucide-store" /></div>
      <div>
        <h2 class="text-heading">Manage stores</h2>
        <p class="max-w-[38.75rem] text-muted leading-[1.55]">Add stores before shopping, correct their names, or merge duplicates by renaming one to an existing store. Renaming updates every matching history entry.</p>
        <form data-testid="store-add" class="mt-4.5 grid grid-cols-[1fr_auto] items-end gap-2.5 max-sm:grid-cols-1" @submit.prevent="addStore">
          <UFormField label="New store name" :ui="manageField" class="min-w-0">
            <UInput v-model="newStoreName" size="lg" />
          </UFormField>
          <UButton class="touch-target" type="submit" label="Add store" icon="i-lucide-plus" :disabled="!newStoreName.trim()" :loading="storeBusy && !editingStoreId" />
        </form>
        <UAlert v-if="storeError" color="error" variant="soft" icon="i-lucide-circle-alert" :description="storeError" class="mt-4 rounded-card px-3 py-2.5 text-sm" />
        <UAlert v-if="storeNotice" color="success" variant="soft" icon="i-lucide-circle-check" :description="storeNotice" class="mt-4 rounded-card px-3 py-2.5 text-sm" />
        <p class="mt-3 -mb-[0.3125rem] text-sm max-w-[38.75rem] text-muted leading-[1.55]">Stores with purchase history can be renamed or merged. Only unused stores can be deleted.</p>
        <ul class="m-[1.125rem_0_0] list-none rounded-card p-0 border border-line">
          <li v-for="store in stores || []" :key="store.id" class="flex items-center justify-between gap-[0.875rem] min-h-[3.875rem] p-[0.625rem_0.75rem_0.625rem_1rem] border-t border-line first:border-t-0 max-sm:flex-col max-sm:items-stretch">
            <form v-if="editingStoreId === store.id" data-testid="store-edit" class="grid w-full grid-cols-[minmax(10rem,1fr)_auto_auto] items-end gap-2 max-sm:grid-cols-2" @submit.prevent="saveStore(store)">
              <UFormField :label="`Rename ${store.name}`" :ui="manageField" class="min-w-0 max-sm:col-span-full">
                <UInput v-model="editingStoreName" autofocus />
              </UFormField>
              <UButton class="touch-target" type="submit" :label="storeMergeTarget(store) ? 'Merge' : 'Save'" :icon="storeMergeTarget(store) ? 'i-lucide-git-merge' : undefined" size="sm" :disabled="!editingStoreName.trim()" :loading="storeBusy" />
              <UButton class="touch-target" type="button" label="Cancel" size="sm" color="neutral" variant="ghost" @click="cancelStoreEdit" />
            </form>
            <template v-else>
              <div><strong class="block">{{ store.name }}</strong><span class="block mt-[0.1875rem] text-muted text-xs">{{ store.uses.toLocaleString() }} {{ store.uses === 1 ? 'entry' : 'entries' }}</span></div>
              <div class="flex flex-wrap gap-1">
                <UButton class="touch-target" type="button" label="Rename" icon="i-lucide-pencil" color="neutral" variant="ghost" @click="startStoreEdit(store)" />
                <UButton class="touch-target" type="button" label="Delete" icon="i-lucide-trash-2" color="error" variant="ghost" :disabled="store.uses > 0" :title="store.uses > 0 ? 'Rename this store to merge its existing entries before deleting it.' : `Delete ${store.name}`" @click="deleteStore(store)" />
              </div>
            </template>
          </li>
        </ul>
      </div>
    </UCard>

    <UCard v-else-if="activeSection === 'categories'" class="mt-4.5 grid grid-cols-[3.375rem_1fr] gap-5 p-[clamp(1.375rem,4vw,2.125rem)] border border-line rounded-card bg-surface shadow-(--shadow) max-sm:grid-cols-1" :ui="{ body: 'contents' }">
      <div class="grid size-[3.125rem] place-items-center rounded-card text-heading text-accent-strong bg-accent-soft" aria-hidden="true"><UIcon name="i-lucide-tags" /></div>
      <div>
        <h2 class="text-heading">Manage categories</h2>
        <p class="max-w-[38.75rem] text-muted leading-[1.55]">Add or rename categories, or merge and remove categories shared by every purchase of an item.</p>
        <form data-testid="category-add" class="mt-4.5 grid grid-cols-[1fr_auto] items-end gap-2.5 max-sm:grid-cols-1" @submit.prevent="addCategory">
          <UFormField label="New category name" :ui="manageField" class="min-w-0">
            <UInput v-model="newCategoryName" size="lg" maxlength="100" />
          </UFormField>
          <UButton class="touch-target" type="submit" label="Add category" icon="i-lucide-plus" :disabled="!newCategoryName.trim()" :loading="categoryAdding" />
        </form>
        <UAlert v-if="categoryError" color="error" variant="soft" icon="i-lucide-circle-alert" :description="categoryError" class="mt-4 rounded-card px-3 py-2.5 text-sm" />
        <UAlert v-if="categoriesLoadError" color="error" variant="soft" icon="i-lucide-circle-alert" description="Could not load categories.">
          <template #actions><UButton type="button" label="Try again" color="neutral" variant="outline" size="sm" @click="loadCategories()" /></template>
        </UAlert>
        <div v-if="categoriesStatus === 'pending'" class="mt-4.5 flex min-h-[6.875rem] items-center gap-[0.5625rem] text-muted"><UIcon name="i-lucide-loader-circle" class="animate-spin [animation-duration:.9s] w-[1.25rem] h-[1.25rem] text-accent" /><span>Loading categories…</span></div>
        <p v-else-if="!categoriesLoadError && !categories?.length" class="mt-3 -mb-[0.3125rem] text-sm max-w-[38.75rem] text-muted leading-[1.55]">No categories yet. Add one here or assign one to an item.</p>
        <ul v-else-if="!categoriesLoadError" class="m-[1.125rem_0_0] list-none rounded-card p-0 border border-line">
          <li v-for="category in categories || []" :key="category.id" class="flex items-center justify-between gap-[0.875rem] min-h-[3.875rem] p-[0.625rem_0.75rem_0.625rem_1rem] border-t border-line first:border-t-0 max-sm:flex-col max-sm:items-stretch">
            <form v-if="editingCategoryId === category.id" data-testid="category-edit" class="grid w-full grid-cols-[minmax(10rem,1fr)_auto_auto] items-end gap-2 max-sm:grid-cols-2" @submit.prevent="saveCategory(category)">
              <UFormField :label="`Rename ${category.name}`" :ui="manageField" class="min-w-0 max-sm:col-span-full">
                <UInput v-model="editingCategoryName" autofocus maxlength="100" />
              </UFormField>
              <UButton class="touch-target" type="submit" label="Save" size="sm" :disabled="!editingCategoryName.trim()" :loading="categoryBusyId === category.id" />
              <UButton class="touch-target" type="button" label="Cancel" size="sm" color="neutral" variant="ghost" @click="editingCategoryId = null" />
            </form>
            <template v-else>
              <div>
                <strong class="block">{{ category.name }}</strong>
                <span class="block mt-[0.1875rem] text-muted text-xs">{{ category.itemCount.toLocaleString() }} {{ category.itemCount === 1 ? 'item' : 'items' }} across {{ category.entryCount.toLocaleString() }} unique {{ category.entryCount === 1 ? 'entry' : 'entries' }}</span>
              </div>
              <div class="flex flex-wrap gap-1">
                <UButton class="touch-target" type="button" label="Rename" icon="i-lucide-pencil" color="neutral" variant="ghost" :disabled="categoryBusyId !== null" @click="startCategoryEdit(category)" />
                <USelectMenu
                  v-model="categoryMergeSelection[category.id]"
                  :items="categoryTargetOptions(category)"
                  value-key="value"
                  label-key="label"
                  :aria-label="`Merge ${category.name} into`"
                  :disabled="categoryBusyId !== null"
                  placeholder="Merge into…"
                  icon="i-lucide-git-merge"
                  variant="ghost"
                  :ui="mergeTriggerUi"
                  @update:model-value="(targetId: string) => handleCategoryMergeSelect(category, targetId)"
                />
                <UButton class="touch-target" type="button" label="Delete" icon="i-lucide-trash-2" color="error" variant="ghost" :disabled="categoryBusyId !== null" @click="requestCategoryDelete(category)" />
              </div>
            </template>
          </li>
        </ul>
      </div>
    </UCard>

    <template v-else-if="activeSection === 'items'">
    <!-- Underline tabs, not pills, so they read as part of the Items page rather than a second section nav. -->
    <UTabs v-model="itemTab" :items="itemTabs" :content="false" variant="link" aria-label="Item tools" class="mt-6" />
    <!-- Rename and merge results show above whichever tab is open. -->
    <UAlert v-if="itemMergeError" color="error" variant="soft" icon="i-lucide-circle-alert" :description="itemMergeError" class="mt-4 rounded-card px-3 py-2.5 text-sm" />
    <UAlert v-if="itemMergeNotice" color="success" variant="soft" icon="i-lucide-circle-check" :description="itemMergeNotice" class="mt-4 rounded-card px-3 py-2.5 text-sm" />
    <!-- KeepAlive keeps unsaved ticks and picks, and avoids repeat AI calls, when switching tabs. -->
    <KeepAlive>
      <UncategorizedItems v-if="itemTab === 'categorize'" :categories="(categories || []).map(category => category.name)" @saved="refreshCategories(); if (duplicateItemsStatus !== 'idle') refreshDuplicateItems()" @count="uncategorizedCount = $event" />
    </KeepAlive>
    <UCard v-if="itemTab === 'history'" class="mt-4.5 grid grid-cols-[3.375rem_1fr] gap-5 p-[clamp(1.375rem,4vw,2.125rem)] border border-line rounded-card bg-surface shadow-(--shadow) max-sm:grid-cols-1" :ui="{ body: 'contents' }">
      <div class="grid size-[3.125rem] place-items-center rounded-card text-heading text-accent-strong bg-accent-soft" aria-hidden="true"><UIcon name="i-lucide-package-search" /></div>
      <div>
        <h2 class="text-heading">Edit item history</h2>
        <p class="max-w-[38.75rem] text-muted leading-[1.55]">Rename an item, set its category for every historical entry, or update package details for selected entries.</p>

        <form data-testid="item-history-editor" class="mt-5 grid grid-cols-[repeat(2,minmax(11.25rem,1fr))] items-end gap-3.5 rounded-card p-4 bg-surface-muted border border-line max-md:grid-cols-1" @submit.prevent="renameItem">
          <UFormField label="Item to edit" :ui="manageField" class="min-w-0">
            <USelectMenu
              v-model="renameItemSource"
              :items="renameItemOptions"
              value-key="value"
              label-key="label"
              description-key="description"
              placeholder="Choose an item"
              :search-input="{ placeholder: 'Search items…' }"
              virtualize
              size="xl"
            />
          </UFormField>
          <UFormField label="Rename to" :ui="manageField" class="min-w-0">
            <UInput v-model="renameItemTarget" aria-label="Rename to" :disabled="!renameItemSource" size="xl" />
          </UFormField>

          <UFormField v-if="renameItemSource" label="Category" :help="`Applies to ${selectedItemUses} historical ${selectedItemUses === 1 ? 'entry' : 'entries'} for this item.`" :ui="manageField" class="min-w-0">
            <CategoryInput v-model="renameItemCategory" aria-label="Item category" :items="(categories || []).map(category => category.name)" />
          </UFormField>
          <UAlert v-if="renameItemSource && categoriesLoadError" color="warning" variant="soft" icon="i-lucide-circle-alert" description="Existing categories could not be loaded. You can still enter a new category.">
            <template #actions><UButton type="button" label="Retry" color="neutral" variant="outline" size="sm" @click="loadCategories()" /></template>
          </UAlert>

          <div v-if="renameItemSource" class="pt-1 border-t border-line col-span-full">
            <UCheckbox v-model="editPackageDetails" label="Also update package quantity and unit" description="Choose exactly which historical package variant should change." />
          </div>

          <div v-if="editPackageDetails" data-testid="item-package-editor" class="grid grid-cols-2 items-end gap-x-4.5 gap-y-4 col-span-full max-md:grid-cols-1">
            <UFormField label="Update scope" :ui="manageField" class="min-w-0">
              <USelectMenu
                v-model="dimensionScope"
                :items="dimensionScopeOptions"
                value-key="value"
                label-key="label"
                description-key="description"
                placeholder="Choose which entries to update"
                :loading="itemDimensionsPending"
                size="xl"
              />
            </UFormField>
            <UFormField v-if="dimensionScope === 'variant'" label="Existing package variant" :ui="manageField" class="min-w-0">
              <USelectMenu
                v-model="dimensionVariant"
                :items="dimensionVariantOptions"
                value-key="value"
                label-key="label"
                description-key="description"
                placeholder="Choose quantity and unit"
                :loading="itemDimensionsPending"
                size="xl"
              />
            </UFormField>
            <UFormField label="New quantity" :ui="manageField" class="min-w-0">
              <UInput v-model="replacementSize" type="number" min="0.001" step="any" inputmode="decimal" placeholder="5" size="xl" />
            </UFormField>
            <UFormField label="New unit" :ui="manageField" class="min-w-0">
              <UnitInput v-model="replacementUnit" />
            </UFormField>
          </div>

          <div v-if="nameWillChange || categoryWillChange || packageWillChange" class="flex gap-2.5 rounded-card p-[0.8125rem_0.875rem] bg-accent-soft border border-accent/38 col-span-full">
            <UIcon name="i-lucide-list-checks" class="flex-[0_0_auto] w-[1.1875rem] h-[1.1875rem] mt-[0.125rem] text-accent-strong" />
            <div>
              <strong class="block">Review this change</strong>
              <span v-if="nameWillChange" class="block mt-[0.1875rem] text-ink text-xs leading-[1.45]">Rename all {{ selectedItemUses }} {{ selectedItemUses === 1 ? 'entry' : 'entries' }} from “{{ renameItemSource }}” to “{{ renameItemTarget.trim() }}”.</span>
              <span v-if="categoryWillChange" class="block mt-[0.1875rem] text-ink text-xs leading-[1.45]">Set category for all purchases of “{{ renameItemTarget.trim() }}” to {{ renameItemCategory || 'Uncategorized' }}.</span>
              <span v-if="packageWillChange" class="block mt-[0.1875rem] text-ink text-xs leading-[1.45]">Change {{ packageUpdateCount }} matching {{ packageUpdateCount === 1 ? 'entry' : 'entries' }} to {{ replacementSize }} {{ replacementUnit.trim() }}. Normalized prices will be recalculated.</span>
            </div>
          </div>

          <div class="flex justify-end col-span-full">
            <UButton type="submit" :label="itemEditButtonLabel" icon="i-lucide-pencil" :loading="itemRenameBusy" :disabled="!renameItemSource || !renameItemTarget.trim() || (!nameWillChange && !categoryWillChange && !packageWillChange)" />
          </div>
        </form>
      </div>
    </UCard>

    <UCard v-if="itemTab === 'duplicates'" class="mt-4.5 grid grid-cols-[3.375rem_1fr] gap-5 p-[clamp(1.375rem,4vw,2.125rem)] border border-line rounded-card bg-surface shadow-(--shadow) max-sm:grid-cols-1" :ui="{ body: 'contents' }">
      <div class="grid size-[3.125rem] place-items-center rounded-card text-heading text-accent-strong bg-accent-soft" aria-hidden="true"><UIcon name="i-lucide-copy-check" /></div>
      <div>
        <h2 class="text-heading">Review likely duplicate names</h2>
        <p class="max-w-[38.75rem] text-muted leading-[1.55]">Choose the name to keep for each suggested group.</p>

        <UAlert v-if="duplicateItemsLoadError" color="error" variant="soft" icon="i-lucide-circle-alert" description="Could not check item names for duplicates." class="mt-4 rounded-card px-3 py-2.5 text-sm">
          <template #actions><UButton type="button" label="Try again" color="neutral" variant="outline" size="sm" @click="loadDuplicateItems()" /></template>
        </UAlert>

        <div v-if="duplicateItemsPending" class="mt-4.5 flex min-h-[6.875rem] items-center gap-[0.5625rem] text-muted"><UIcon name="i-lucide-loader-circle" class="animate-spin [animation-duration:.9s] w-[1.25rem] h-[1.25rem] text-accent" /><span>Checking item names…</span></div>
        <div v-else-if="!duplicateItemsLoadError && !duplicateItems?.groups.length && !duplicateItems?.hiddenGroups.length" class="mt-4.5 flex min-h-24 items-center gap-[0.8125rem] rounded-card p-4.5 text-muted border border-dashed border-line">
          <UIcon name="i-lucide-circle-check-big" class="w-[2rem] h-[2rem] text-accent" />
          <div><strong class="block">No likely duplicates</strong><span class="block mt-[0.1875rem] text-sm">Your item names look consistent.</span></div>
        </div>
        <template v-else-if="!duplicateItemsLoadError">
          <p class="mt-4.5 -mb-2 text-xs max-w-[38.75rem] text-muted leading-[1.55]">Showing {{ visibleDuplicateItemGroups.length }} of {{ duplicateItems?.groups.length || 0 }} suggestions, ordered by purchase history.</p>
          <ul data-testid="item-duplicate-list" class="m-[1.25rem_0_0] grid list-none gap-4 p-0">
          <li v-for="group in visibleDuplicateItemGroups" :key="group.id" class="overflow-hidden border border-line rounded-card bg-surface">
            <div class="flex items-center justify-between gap-3.5 p-[0.9375rem_1.0625rem] bg-surface-muted">
              <div>
                <strong class="block">{{ group.variants.length }} similar names</strong>
                <span class="block mt-[0.1875rem] text-muted text-xs">{{ group.reasons.join(', ') }}</span>
              </div>
              <UBadge :label="`${group.variants.reduce((total, variant) => total + variant.uses, 0)} entries`" color="neutral" variant="soft" />
            </div>
            <div class="grid">
              <label v-for="variant in group.variants" :key="variant.name" :class="itemTargets[group.id] === variant.name ? 'bg-accent-soft' : 'hover:bg-accent-soft/55'" class="grid grid-cols-[auto_minmax(0,_1fr)_auto] gap-[0.6875rem] items-center min-h-[3.875rem] p-[0.625rem_1.0625rem] border-t border-line cursor-pointer max-sm:grid-cols-[auto_minmax(0,1fr)]">
                <input v-model="itemTargets[group.id]" type="radio" :name="`item-target-${group.id}`" :value="variant.name" class="w-[1.0625rem] h-[1.0625rem] accent-accent">
                <span><strong class="block">{{ variant.name }}</strong><small :class="itemTargets[group.id] === variant.name ? 'text-ink' : 'text-muted'" class="block mt-[0.1875rem] text-xs">{{ variant.uses }} {{ variant.uses === 1 ? 'entry' : 'entries' }}, last used {{ variant.lastUsed }}</small></span>
                <span :class="itemTargets[group.id] === variant.name ? 'text-accent-strong' : 'text-muted'" class="text-xs font-bold max-sm:col-start-2">{{ itemTargets[group.id] === variant.name ? 'Keep this name' : 'Merge this name' }}</span>
              </label>
            </div>
            <div class="flex items-center justify-between gap-4.5 p-[0.875rem_1.0625rem] border-t border-line max-sm:items-stretch max-sm:flex-col">
              <span class="max-w-[30rem] text-muted text-xs leading-[1.45]">The other{{ group.variants.length > 2 ? ` ${group.variants.length - 1}` : '' }} {{ group.variants.length === 2 ? 'name' : 'names' }} will be replaced throughout purchase history.</span>
              <div class="flex gap-2">
                <UButton class="max-sm:w-full max-sm:justify-center" type="button" label="Hide suggestion" icon="i-lucide-eye-off" color="neutral" variant="ghost" :loading="itemReviewBusy === group.id" :disabled="itemMergeBusy !== null || itemReviewBusy !== null" @click="setItemGroupHidden(group, true)" />
                <UButton class="max-sm:w-full max-sm:justify-center" type="button" label="Merge variants" icon="i-lucide-git-merge" :loading="itemMergeBusy === group.id" :disabled="itemMergeBusy !== null || itemReviewBusy !== null" @click="mergeItemGroup(group)" />
              </div>
            </div>
          </li>
          </ul>
          <UButton
            v-if="visibleDuplicateItemGroups.length < (duplicateItems?.groups.length || 0)"
            class="mt-4 w-full justify-center"
            type="button"
            label="Show 30 more"
            icon="i-lucide-chevron-down"
            color="neutral"
            variant="outline"
            @click="visibleItemGroupCount += 30"
          />
          <div v-if="duplicateItems?.hiddenGroups.length" class="mt-4.5 grid justify-items-start gap-2.5">
            <UButton type="button" :label="showHiddenItemGroups ? 'Hide dismissed suggestions' : `Show ${duplicateItems.hiddenGroups.length} hidden ${duplicateItems.hiddenGroups.length === 1 ? 'suggestion' : 'suggestions'}`" :icon="showHiddenItemGroups ? 'i-lucide-eye-off' : 'i-lucide-eye'" color="neutral" variant="outline" @click="showHiddenItemGroups = !showHiddenItemGroups" />
            <ul v-if="displayedHiddenItemGroups.length" class="m-0 w-full list-none rounded-card p-0 border border-line">
              <li v-for="group in displayedHiddenItemGroups" :key="group.id" class="flex items-center justify-between gap-3 p-[0.625rem_0.75rem_0.625rem_1rem] border-t border-line first:border-t-0">
                <span><strong class="block">{{ group.variants.map(variant => variant.name).join(', ') }}</strong><small class="block mt-[0.1875rem] text-muted">{{ group.variants.reduce((total, variant) => total + variant.uses, 0) }} entries</small></span>
                <UButton type="button" label="Unhide" icon="i-lucide-undo-2" color="neutral" variant="ghost" :loading="itemReviewBusy === group.id" :disabled="itemReviewBusy !== null" @click="setItemGroupHidden(group, false)" />
              </li>
            </ul>
          </div>
        </template>
      </div>
    </UCard>
    </template>

    <MealieManage v-else-if="activeSection === 'mealie'" />

    <section v-else-if="activeSection === 'transfer'" class="mt-0" aria-label="Import and export tools">
      <UCard class="mt-4.5 grid grid-cols-[3.375rem_1fr] gap-5 p-[clamp(1.375rem,4vw,2.125rem)] border border-line rounded-card bg-surface shadow-(--shadow) max-sm:grid-cols-1" :ui="{ body: 'contents' }">
        <div class="grid size-[3.125rem] place-items-center rounded-card text-heading text-accent-strong bg-accent-soft" aria-hidden="true">↑</div>
        <div>
          <h2 class="text-heading">Import purchases</h2>
          <p class="max-w-[38.75rem] text-muted leading-[1.55]">Add purchases from a CSV or XLSX file that uses the template below, or from a previous purchase export. Purchases are added to what's already here and aren't checked for duplicates, so importing a file twice adds them twice. Categories in the file replace an item's current category, and a blank category clears it.</p>
          <div class="flex flex-wrap gap-3 mt-[1.125rem]">
            <label class="grid min-h-12 min-w-55 flex-1 cursor-pointer items-center rounded-input p-[0_1rem] border border-dashed border-line-control focus-within:border-accent focus-within:outline-3 focus-within:outline-offset-2 focus-within:outline-(--focus-ring)">
              <input type="file" accept=".xlsx,.csv,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" @change="selectFile" class="absolute w-[0.0625rem] h-[0.0625rem] [opacity:0]">
              <span class="overflow-hidden text-muted text-ellipsis whitespace-nowrap">{{ file?.name || 'Choose CSV or XLSX' }}</span>
            </label>
            <UButton class="touch-target" type="button" icon="i-lucide-upload" label="Import" :disabled="!file" :loading="importing" @click="importFile" />
          </div>
          <UButton class="touch-target" type="button" label="Download CSV template" icon="i-lucide-download" color="neutral" variant="ghost" @click="downloadCsvTemplate" />
          <UAlert v-if="result" color="success" variant="soft" icon="i-lucide-circle-check" :description="`Imported ${result.imported.toLocaleString()} rows${result.skipped ? `; skipped ${result.skipped}` : ''}.`" class="mt-4 rounded-card px-3 py-2.5 text-sm" />
          <UAlert v-if="errorMessage" color="error" variant="soft" icon="i-lucide-circle-alert" :description="errorMessage" class="mt-4 rounded-card px-3 py-2.5 text-sm" />
        </div>
      </UCard>

      <UCard class="mt-4.5 grid grid-cols-[3.375rem_1fr] gap-5 p-[clamp(1.375rem,4vw,2.125rem)] border border-line rounded-card bg-surface shadow-(--shadow) max-sm:grid-cols-1" :ui="{ body: 'contents' }">
        <div class="grid size-[3.125rem] place-items-center rounded-card text-heading text-accent-strong bg-accent-soft" aria-hidden="true">↓</div>
        <div>
          <h2 class="text-heading">Export purchase history</h2>
          <p class="max-w-[38.75rem] text-muted leading-[1.55]">Download every purchase as a CSV or XLSX file, one row per purchase. This isn't a full backup: saved recipes, food mappings and preferences aren't included. To keep those, back up the database.</p>
          <div class="flex flex-wrap gap-3 mt-[1.125rem]">
            <UButton class="touch-target" type="button" label="Download CSV" icon="i-lucide-file-text" color="neutral" variant="outline" :loading="exporting === 'csv'" @click="exportCsv" />
            <UButton class="touch-target" type="button" label="Download XLSX" icon="i-lucide-file-spreadsheet" :loading="exporting === 'xlsx'" @click="exportXlsx" />
          </div>
        </div>
      </UCard>
    </section>

    <section v-else-if="activeSection === 'preferences'" class="mt-0" aria-label="Preferences">
      <UCard class="mt-4.5 grid grid-cols-[3.375rem_1fr] gap-5 p-[clamp(1.375rem,4vw,2.125rem)] border border-line rounded-card bg-surface shadow-(--shadow) max-sm:grid-cols-1" :ui="{ body: 'contents' }">
        <div class="grid size-[3.125rem] place-items-center rounded-card text-heading text-accent-strong bg-accent-soft" aria-hidden="true"><UIcon name="i-lucide-sliders-horizontal" /></div>
        <div>
          <h2 class="text-heading">Receipt entry prompts</h2>
          <UAlert v-if="backfillPromptsError" color="error" variant="soft" icon="i-lucide-circle-alert" :description="backfillPromptsError" class="mt-4 rounded-card px-3 py-2.5 text-sm">
            <template #actions><UButton type="button" label="Try again" color="neutral" variant="outline" @click="loadBackfillPrompts" /></template>
          </UAlert>
          <USwitch
            :model-value="backfillPromptsEnabled"
            :disabled="!backfillPromptsLoaded"
            label="Prompt before updating previous entries"
            description="When enabled, ask before filling missing quantity or unit values in older entries for the same item. When disabled, older entries stay unchanged."
            :ui="{ description: 'max-w-[38.75rem]' }"
            @update:model-value="saveBackfillPrompts($event === true)"
          />
        </div>
      </UCard>
    </section>

    <section v-else class="mt-0" aria-label="Maintenance tools">
      <UCard class="mt-4.5 grid grid-cols-[3.375rem_1fr] gap-5 p-[clamp(1.375rem,4vw,2.125rem)] border border-line rounded-card bg-surface shadow-(--shadow) max-sm:grid-cols-1" :ui="{ body: 'contents' }">
        <div class="grid size-[3.125rem] place-items-center rounded-card text-heading text-danger bg-danger-soft" aria-hidden="true"><UIcon name="i-lucide-database-zap" /></div>
        <div>
          <h2 class="text-heading">Reset database</h2>
          <p class="max-w-[38.75rem] text-muted leading-[1.55]">{{ resetDescription }}</p>

          <UAlert v-if="resetComplete" color="success" variant="soft" icon="i-lucide-circle-check" description="The database was reset. Receipt Box is ready for fresh data." class="mt-4 rounded-card px-3 py-2.5 text-sm" />
          <UAlert v-if="resetError" color="error" variant="soft" icon="i-lucide-circle-alert" :description="resetError" class="mt-4 rounded-card px-3 py-2.5 text-sm" />

          <div v-if="resetConfirming" class="mt-5 max-w-130 rounded-card p-4.5 bg-danger-soft border border-danger/55">
            <UFormField :ui="{ ...manageField, label: 'font-bold text-ink' }" class="min-w-0">
              <template #label>Type <strong>RESET</strong> to confirm</template>
              <UInput v-model="resetConfirmation" autocomplete="off" :spellcheck="false" placeholder="RESET" aria-label="Type RESET to confirm database reset" />
            </UFormField>
            <div class="mt-3.5 flex flex-wrap justify-end gap-2.5 max-sm:*:flex-1">
              <UButton type="button" label="Cancel" color="neutral" variant="ghost" :disabled="resetBusy" @click="cancelDatabaseReset" />
              <UButton type="button" label="Permanently reset database" icon="i-lucide-trash-2" color="error" :disabled="resetConfirmation !== 'RESET'" :loading="resetBusy" @click="resetDatabase" />
            </div>
          </div>
          <UButton v-else class="mt-4.5" type="button" label="Reset database" icon="i-lucide-trash-2" color="error" variant="outline" @click="beginDatabaseReset" />
        </div>
      </UCard>
    </section>

    <UModal
      :open="Boolean(itemConflict)"
      :title="itemConflictTitle"
      :description="`These items have different ${itemConflict?.foods.length ? (itemConflict?.categories.length ? 'categories and Mealie foods' : 'Mealie foods') : 'categories'}. Choose what to keep for all purchases of ${itemConflict?.target || 'the merged item'}.`"
      @update:open="!$event && (itemConflict = null)"
    >
      <template #body>
        <div class="grid gap-4">
          <UFormField v-if="itemConflict?.categories.length" label="Category" :ui="fieldSpacing">
            <USelectMenu v-model="conflictCategory" :items="itemConflict.categories" placeholder="Choose a category…" class="w-full" />
          </UFormField>
          <UFormField v-if="itemConflict?.foods.length" label="Mealie food" :ui="fieldSpacing">
            <USelectMenu v-model="conflictFood" :items="conflictFoodOptions" value-key="value" label-key="label" placeholder="Choose a food…" class="w-full" />
          </UFormField>
        </div>
      </template>
      <template #footer>
        <div class="flex w-full justify-end gap-2">
          <UButton label="Cancel" color="neutral" variant="ghost" @click="itemConflict = null" />
          <UButton label="Apply changes" :disabled="itemConflictUnresolved" @click="resolveItemConflict" />
        </div>
      </template>
    </UModal>

    <ConfirmModal
      v-if="pendingConfirmation"
      :open="Boolean(pendingConfirmation)"
      :title="pendingConfirmation.title"
      :description="pendingConfirmation.description"
      :confirm-label="pendingConfirmation.confirmLabel"
      :confirm-color="pendingConfirmation.confirmColor"
      :loading="confirmationBusy"
      @update:open="!$event && (pendingConfirmation = null)"
      @confirm="confirmPendingAction"
    />
  </div>
</template>
