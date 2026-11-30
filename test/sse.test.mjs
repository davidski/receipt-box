import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { linkSegments, readAskEvents } from '../app/utils/ask.ts'
import { readSse } from '../app/utils/sse.ts'
import { itemPath } from '../app/utils/item-path.ts'

const encoder = new TextEncoder()
const streamOf = chunks => new ReadableStream({
  start(controller) {
    for (const chunk of chunks) controller.enqueue(typeof chunk === 'string' ? encoder.encode(chunk) : chunk)
    controller.close()
  }
})
const collect = async iterable => {
  const out = []
  for await (const item of iterable) out.push(item)
  return out
}

describe('readSse', () => {
  test('parses several events in one chunk', async () => {
    const events = await collect(readSse(streamOf(['event: text\ndata: {"a":1}\n\nevent: done\ndata: {}\n\n'])))
    assert.deepEqual(events, [{ event: 'text', data: '{"a":1}' }, { event: 'done', data: '{}' }])
  })

  test('reassembles an event split at every byte boundary', async () => {
    const raw = 'event: text\ndata: {"delta":"héllo"}\n\nevent: done\ndata: {}\n\n'
    const bytes = encoder.encode(raw)
    const chunks = Array.from(bytes, byte => Uint8Array.of(byte))
    assert.deepEqual(await collect(readSse(streamOf(chunks))), [
      { event: 'text', data: '{"delta":"héllo"}' },
      { event: 'done', data: '{}' }
    ])
  })

  test('handles CRLF, comments, defaults, multi-line data and optional space', async () => {
    const events = await collect(readSse(streamOf([': ping\r\ndata:one\r\ndata: two\r\n\r\n', 'id: 7\nretry: 5\nevent\n\n'])))
    assert.deepEqual(events, [{ event: 'message', data: 'one\ntwo' }])
  })

  test('drops an event cut off before its blank line', async () => {
    assert.deepEqual(await collect(readSse(streamOf(['event: text\ndata: {"delta":"x"}\n']))), [])
  })

  test('propagates a stream error such as an abort', async () => {
    const abort = new DOMException('aborted', 'AbortError')
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('event: text\ndata: {}\n\n'))
      },
      pull(controller) {
        controller.error(abort)
      }
    })
    const seen = []
    await assert.rejects(async () => { for await (const event of readSse(stream)) seen.push(event) }, { name: 'AbortError' })
    assert.equal(seen.length, 1)
  })

  test('cancels the source when the consumer stops early', async () => {
    let cancelled = false
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('data: a\n\ndata: b\n\n'))
      },
      cancel() { cancelled = true }
    })
    for await (const event of readSse(stream)) {
      assert.equal(event.data, 'a')
      break
    }
    assert.equal(cancelled, true)
  })
})

describe('readAskEvents', () => {
  test('maps the SSE contract to typed events', async () => {
    const events = await collect(readAskEvents(streamOf([
      'event: text\ndata: {"delta":"Hi"}\n\nevent: tool\ndata: {"name":"search_items","args":{"query":"milk"},"rows":3,"truncated":false}\n\n',
      'event: error\ndata: {"message":"Too many steps"}\n\nevent: done\ndata: {}\n\n'
    ])))
    assert.deepEqual(events, [
      { type: 'text', delta: 'Hi' },
      { type: 'tool', name: 'search_items', args: { query: 'milk' }, rows: 3, truncated: false },
      { type: 'error', message: 'Too many steps' },
      { type: 'done' }
    ])
  })

  test('skips unknown events and malformed JSON', async () => {
    const events = await collect(readAskEvents(streamOf(['event: ping\ndata: {}\n\nevent: text\ndata: {oops\n\nevent: text\ndata: {"delta":"ok"}\n\n'])))
    assert.deepEqual(events, [{ type: 'text', delta: 'ok' }])
  })
})

describe('linkSegments', () => {
  test('returns the text untouched without names', () => {
    assert.deepEqual(linkSegments('Milk rose', []), [{ text: 'Milk rose' }])
    assert.deepEqual(linkSegments('Milk rose', ['  ', '']), [{ text: 'Milk rose' }])
  })

  test('links each case-insensitive occurrence, preferring the longest name', () => {
    assert.deepEqual(linkSegments('Whole Milk and milk (whole milk).', ['milk', 'Whole milk']), [
      { text: 'Whole Milk', to: itemPath('Whole milk') },
      { text: ' and ' },
      { text: 'milk', to: itemPath('milk') },
      { text: ' (' },
      { text: 'whole milk', to: itemPath('Whole milk') },
      { text: ').' }
    ])
  })

  test('escapes regex characters in names and handles a name at the very end', () => {
    assert.deepEqual(linkSegments('Try 2% (organic) milk', ['2% (organic) milk']), [
      { text: 'Try ' },
      { text: '2% (organic) milk', to: itemPath('2% (organic) milk') }
    ])
  })
})
