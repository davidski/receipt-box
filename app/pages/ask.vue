<script setup lang="ts">
import type { AskEvent } from '~/utils/ask'

type ToolPart = { type: 'dynamic-tool', toolName: string, toolCallId: string, state: 'output-available', input: Record<string, unknown>, output: { rows: number, truncated: boolean, items?: string[], error?: string } }
type TextPart = { type: 'text', text: string }
type Message = { id: string, role: 'user' | 'assistant', parts: Array<TextPart | ToolPart> }
type Status = 'ready' | 'submitted' | 'streaming' | 'error'

const storageKey = 'receipt-box:ask'
const starters = ['Price anomalies this year', 'Where am I overpaying vs other stores?', 'Why did spending go up last month?']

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
  <div class="mx-auto flex w-full max-w-3xl flex-col gap-4">
    <div class="flex items-center justify-between gap-3">
      <h1 class="m-0 text-title font-semibold">Ask</h1>
      <UButton v-if="messages.length" icon="i-lucide-square-pen" label="New chat" color="neutral" variant="outline" @click="clear" />
    </div>

    <UAlert v-if="!pending && !enabled" color="neutral" variant="subtle" icon="i-lucide-message-circle-off" title="Ask is not available" description="An AI provider has not been configured for this server." />

    <template v-else-if="enabled">
      <div v-if="!messages.length" class="flex flex-col items-start gap-2">
        <p class="m-0 text-muted">Ask about your receipts and prices.</p>
        <UButton v-for="starter in starters" :key="starter" :label="starter" color="neutral" variant="subtle" @click="send(starter)" />
      </div>

      <!-- UChatMessages sizes its last message from its nearest scrolling ancestor, so give it a bounded one. -->
      <div v-else class="max-h-[calc(100dvh-24rem)] min-h-64 overflow-y-auto">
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

      <UChatPrompt v-model="input" placeholder="Ask about your receipts…" :error="status === 'error' ? new Error(errorMessage) : undefined" @submit="send(input)">
        <UChatPromptSubmit :status="status" @stop="stop" @reload="retry" />
      </UChatPrompt>
    </template>
  </div>
</template>
