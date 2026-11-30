export type SseEvent = { event: string, data: string }

/**
 * Parse a Server-Sent Events byte stream into events. Events may be split across
 * chunks or share one; `data:` lines of one event are joined with "\n".
 * Rejects if the underlying stream errors (e.g. the fetch was aborted).
 */
export async function* readSse(body: ReadableStream<Uint8Array>): AsyncGenerator<SseEvent> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let event = 'message'
  let data: string[] = []

  function* flushLines(lines: string[]) {
    for (const line of lines) {
      if (line === '') {
        if (data.length) yield { event, data: data.join('\n') }
        event = 'message'
        data = []
      } else if (!line.startsWith(':')) {
        const colon = line.indexOf(':')
        const field = colon === -1 ? line : line.slice(0, colon)
        const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '')
        if (field === 'event') event = value
        else if (field === 'data') data.push(value)
      }
    }
  }

  try {
    while (true) {
      const { done, value } = await reader.read()
      buffer += decoder.decode(value, { stream: !done })
      // ponytail: LF and CRLF only (what h3 emits); a bare-CR line ending is not supported.
      const lines = buffer.split(/\r?\n/)
      buffer = lines.pop()! // unterminated remainder; at end of stream it is dropped
      yield* flushLines(lines)
      if (done) return
    }
  } finally {
    // Lets the server see a disconnect when the consumer stops early.
    await reader.cancel().catch(() => {})
  }
}
