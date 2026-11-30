<script setup lang="ts">
import type { AskEvent } from '~/utils/ask'

type ToolPart = { type: 'dynamic-tool', toolName: string, toolCallId: string, state: 'output-available', input: Record<string, unknown>, output: { rows: number, truncated: boolean, items?: string[], error?: string } }
type TextPart = { type: 'text', text: string }
type Message = { id: string, role: 'user' | 'assistant', parts: Array<TextPart | ToolPart> }
type Status = 'ready' | 'submitted' | 'streaming' | 'error'

const storageKey = 'receipt-box:ask'
const starters = [
  'Which groceries cost unusually more this year?',
  'Where am I overpaying compared with other stores?',
  'Why did my spending change last month?',
  'How have egg prices changed?',
  'How much did I spend each month this year?',
  'Which items did I spend the most on this month?'
]

const { apiUrl } = useApi()
const { enabled, pending } = useAskConfig()

function load(): Message[] {
  try {
    const parsed = JSON.parse(sessionStorage.getItem(storageKey) ?? '[]')
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function save() {
  try {
    sessionStorage.setItem(storageKey, JSON.stringify(messages.value))
  } catch {
    // Storage unavailable: the conversation just won't survive a reload.
  }
}

const messages = ref<Message[]>(load())
const status = ref<Status>('ready')
const errorMessage = ref('')
const input = ref('')
let controller: AbortController | null = null

const busy = computed(() => status.value === 'submitted' || status.value === 'streaming')
const textOf = (message: Message) => message.parts.flatMap(part => part.type === 'text' ? [part.text] : []).join('')
// Item names the server found in each tool result; older tool events without `items` fall back to price_history's item argument.
const itemNames = (message: Message) => message.parts.flatMap((part) => {
  if (part.type !== 'dynamic-tool') return []
  if (Array.isArray(part.output.items)) return part.output.items.filter(name => typeof name === 'string')
  return part.toolName === 'price_history' && typeof part.input.item === 'string' ? [part.input.item] : []
})
const toolText = (part: ToolPart) => `Ran ${part.toolName}`
const toolSuffix = (part: ToolPart) => part.output.error ? 'failed' : `${part.output.rows} ${part.output.rows === 1 ? 'row' : 'rows'}${part.output.truncated ? ' (truncated)' : ''}`

function apply(event: AskEvent, assistant: Message) {
  if (event.type === 'text') {
    const last = assistant.parts.at(-1)
    if (last?.type === 'text') last.text += event.delta
    else assistant.parts.push({ type: 'text', text: event.delta })
  } else if (event.type === 'tool') {
    assistant.parts.push({
      type: 'dynamic-tool',
      toolName: event.name,
      toolCallId: `${assistant.id}-${assistant.parts.length}`,
      state: 'output-available',
      input: event.args ?? {},
      output: { rows: event.rows, truncated: event.truncated, items: event.items, error: event.error }
    })
  }
}

async function run() {
  controller = new AbortController()
  status.value = 'submitted'
  errorMessage.value = ''
  // The server caps each message at 4000 chars and the thread at 50 messages.
  const body = { messages: messages.value.slice(-50).map(message => ({ role: message.role, content: textOf(message).slice(0, 4000) })).filter(message => message.content) }
  let assistant: Message | null = null
  try {
    const response = await fetch(apiUrl('/ask'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal
    })
    if (!response.ok || !response.body) throw new Error(response.status === 404 ? 'Ask is not configured.' : `Request failed (${response.status}).`)
    for await (const event of readAskEvents(response.body)) {
      if (event.type === 'error') throw new Error(event.message)
      if (event.type === 'done') break
      if (!assistant) {
        messages.value.push({ id: crypto.randomUUID(), role: 'assistant', parts: [] })
        // Re-read through the reactive array so later mutations trigger renders.
        assistant = messages.value.at(-1)!
        status.value = 'streaming'
      }
      apply(event, assistant)
    }
    status.value = 'ready'
  } catch (error) {
    if (controller?.signal.aborted) status.value = 'ready'
    else {
      errorMessage.value = error instanceof Error ? error.message : 'Something went wrong.'
      status.value = 'error'
    }
  } finally {
    controller = null
    save()
  }
}

async function send(text: string) {
  const content = text.trim()
  if (!content || busy.value) return
  messages.value.push({ id: crypto.randomUUID(), role: 'user', parts: [{ type: 'text', text: content }] })
  input.value = ''
  await run()
}

function retry() {
  // Drop any partial reply to the last question, then ask again.
  while (messages.value.length && messages.value.at(-1)!.role === 'assistant') messages.value.pop()
  if (messages.value.length) void run()
}

function stop() {
  controller?.abort()
}

function clear() {
  stop()
  messages.value = []
  errorMessage.value = ''
  status.value = 'ready'
  save()
}

onBeforeUnmount(stop)
</script>

<template>
  <div class="ask-page mx-auto flex min-h-0 w-full max-w-300 flex-col">
    <header class="page-heading my-[0.9375rem] mb-8 flex shrink-0 items-end justify-between gap-3">
      <h1 class="leading-[1.04] text-display">Ask your receipts</h1>
      <UButton v-if="messages.length" icon="i-lucide-square-pen" label="New chat" color="neutral" variant="outline" @click="clear" />
    </header>

    <UAlert v-if="!pending && !enabled" color="neutral" variant="subtle" icon="i-lucide-message-circle-off" title="Ask is not available" description="An AI provider has not been configured for this server." />

    <template v-else-if="enabled">
      <div v-if="!messages.length" class="flex min-h-0 flex-1 flex-col items-start gap-2 overflow-y-auto p-1.5">
        <div class="mt-auto grid w-full auto-rows-24 grid-cols-2 gap-2 sm:auto-rows-[4.5rem]">
          <UButton
            v-for="starter in starters"
            :key="starter"
            color="neutral"
            variant="subtle"
            class="min-w-0 justify-center text-center"
            @click="send(starter)"
          >
            {{ starter }}
          </UButton>
        </div>
      </div>

      <!-- UChatMessages sizes its last message from its nearest scrolling ancestor, so give it a bounded one. -->
      <div v-else class="min-h-0 flex-1 overflow-y-auto p-1.5">
        <UChatMessages :messages="messages as any" :status="status" :should-auto-scroll="true">
          <template #content="{ message }">
            <div class="flex flex-col gap-2">
              <template v-for="(part, index) in (message as unknown as Message).parts" :key="index">
                <p v-if="part.type === 'text'" class="m-0 whitespace-pre-wrap wrap-anywhere">
                  <template v-for="(segment, i) in linkSegments(part.text, message.role === 'assistant' ? itemNames(message as unknown as Message) : [])" :key="i">
                    <NuxtLink v-if="segment.to" :to="segment.to" class="underline">{{ segment.text }}</NuxtLink>
                    <template v-else>{{ segment.text }}</template>
                  </template>
                </p>
                <UChatTool v-else :text="toolText(part)" :suffix="toolSuffix(part)" icon="i-lucide-wrench">
                  <template v-if="part.toolName === 'run_sql' && typeof part.input.query === 'string'" #default>
                    <pre class="m-0 overflow-x-auto font-mono text-xs">{{ part.input.query }}</pre>
                  </template>
                </UChatTool>
              </template>
            </div>
          </template>
        </UChatMessages>
      </div>

      <UAlert v-if="status === 'error'" color="error" variant="subtle" icon="i-lucide-circle-alert" title="Something went wrong" :description="errorMessage" />

      <UChatPrompt
        v-model="input"
        class="shrink-0 bg-default ring ring-default"
        variant="naked"
        :autofocus="false"
        :maxrows="5"
        :ui="{ base: 'px-3 focus:outline-none focus-visible:outline-solid! focus-visible:outline-2! focus:border-(--line-control)' }"
        aria-label="Ask about your receipts"
        placeholder="Ask about your receipts…"
        :error="status === 'error' ? new Error(errorMessage) : undefined"
        @submit="send(input)"
      >
        <UChatPromptSubmit :status="status" @stop="stop" @reload="retry" />
      </UChatPrompt>
    </template>
  </div>
</template>

<style scoped>
/* Let the header take its actual height and keep the existing mobile navigation clearance. */
:global(div:has(> main > .ask-page)) {
  display: grid;
  grid-template-rows: auto minmax(0, 1fr);
  height: 100dvh;
}

:global(main:has(> .ask-page)) {
  display: flex;
  min-height: 0;
}

@media (width > 900.01px) {
  :global(main:has(> .ask-page)) {
    padding-bottom: 1rem;
  }
}
</style>
