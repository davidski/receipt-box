import { aiConfig, askInstructions, streamAsk, type AskMessage } from '../utils/ai'
import { aiSqlReady } from '../utils/ai-database'
import { askToolDefs, runAskTool } from '../utils/ask-tools'
import { aiDb, db } from '../utils/db'

// Contract (SSE, JSON data): text {delta} · tool {name, args, rows, truncated, items?, error?}; items = distinct item names in the result rows (max 50), omitted when none · done {} · error {message}.
export default defineEventHandler(async (event) => {
  const config = aiConfig()
  if (!config) throw createError({ statusCode: 404, statusMessage: 'Ask is not configured' })

  const body = await readBody<{ messages?: unknown }>(event)
  const messages = body?.messages
  const valid = Array.isArray(messages) && messages.length >= 1 && messages.length <= 50
    && messages.every(message => message && (message.role === 'user' || message.role === 'assistant')
      && typeof message.content === 'string' && message.content.length <= 4000)
    && messages.at(-1).role === 'user'
  if (!valid) throw createError({ statusCode: 400, statusMessage: 'Send 1-50 messages of at most 4000 characters, ending with a user message' })

  const sql = db()
  const aiSql = aiDb()
  const sqlEnabled = aiSqlReady() && aiSql !== undefined
  const stream = createEventStream(event)
  const controller = new AbortController()
  stream.onClosed(() => controller.abort())

  void streamAsk(config, {
    messages: messages as AskMessage[],
    tools: askToolDefs(sqlEnabled),
    instructions: askInstructions(sqlEnabled),
    runTool: (name, args) => runAskTool(sql, aiSql, name, args),
    emit: (name, data) => { void stream.push({ event: name, data: JSON.stringify(data) }) },
    signal: controller.signal
  }).finally(() => stream.close())

  return stream.send()
})
