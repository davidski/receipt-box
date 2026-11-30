import { itemPath } from './item-path.ts'
import { readSse } from './sse.ts'

export type AskEvent =
  | { type: 'text', delta: string }
  | { type: 'tool', name: string, args: Record<string, unknown>, rows: number, truncated: boolean, items?: string[], error?: string }
  | { type: 'done' }
  | { type: 'error', message: string }

/** Typed SSE events from POST /api/ask; unknown event names and malformed JSON are skipped. */
export async function* readAskEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<AskEvent> {
  for await (const { event, data } of readSse(body)) {
    if (event !== 'text' && event !== 'tool' && event !== 'done' && event !== 'error') continue
    let payload: Record<string, unknown>
    try {
      payload = JSON.parse(data)
    } catch {
      continue
    }
    yield { ...payload, type: event } as AskEvent
  }
}

export type TextSegment = { text: string, to?: string }

/**
 * Split reply text so each occurrence of a known item name carries its item link.
 * Longest names win so "whole milk" is not shadowed by "milk".
 */
export function linkSegments(text: string, names: string[]): TextSegment[] {
  const unique = [...new Set(names.map(name => name.trim()).filter(Boolean))].sort((a, b) => b.length - a.length)
  if (!unique.length) return [{ text }]
  const pattern = new RegExp(unique.map(name => name.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'gi')
  const lookup = new Map(unique.map(name => [name.toLowerCase(), name]))
  const segments: TextSegment[] = []
  let last = 0
  for (const match of text.matchAll(pattern)) {
    if (match.index > last) segments.push({ text: text.slice(last, match.index) })
    segments.push({ text: match[0], to: itemPath(lookup.get(match[0].toLowerCase()) ?? match[0]) })
    last = match.index + match[0].length
  }
  if (last < text.length) segments.push({ text: text.slice(last) })
  return segments
}
