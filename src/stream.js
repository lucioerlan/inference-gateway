// Decode UTF-8 incrementally. Arbitrary network boundaries need not match
// the boundaries of a UTF-8 character, an SSE field or a JSON payload.
export async function* frames(body) {
  let buffer = ''
  let bytes = 0
  for await (const chunk of body.pipeThrough(new TextDecoderStream('utf-8', { fatal: true }))) {
    bytes += Buffer.byteLength(chunk)
    if (bytes > 4 * 1024 * 1024) throw Error('response limit')
    buffer += chunk
    let match
    while ((match = /\r?\n\r?\n/.exec(buffer))) {
      const event = buffer.slice(0, match.index)
      if (Buffer.byteLength(event) > 128 * 1024) throw Error('oversized event')
      buffer = buffer.slice(match.index + match[0].length)
      const data = event
        .split(/\r?\n/)
        .filter((x) => x.startsWith('data:'))
        .map((x) => x.slice(5).trimStart())
        .join('\n')
      if (data) yield data
    }
    if (Buffer.byteLength(buffer) > 128 * 1024) throw Error('oversized event')
  }
}

// A provider is never retried once a request may have been accepted by it.
// Only explicit overload responses before output are eligible for failover.
export async function relay({ providers, payload, signal, send, stats, requestId }) {
  for (const provider of providers) {
    if (signal.aborted) return { status: 'cancelled' }
    let cost,
      started = false,
      finished = false,
      response
    const labels = { provider: provider.id }
    const attempt = AbortSignal.any([signal, AbortSignal.timeout(120000)])
    try {
      const headers = {
        'content-type': 'application/json',
        accept: 'text/event-stream',
        'x-request-id': requestId,
      }
      if (provider.key) headers.authorization = 'Bearer ' + provider.key
      response = await fetch(provider.url, {
        method: 'POST',
        headers,
        signal: attempt,
        redirect: 'error',
        body: JSON.stringify({
          ...payload,
          model: provider.model,
          stream: true,
          stream_options: { include_usage: true },
        }),
      })
      if ([429, 503].includes(response.status)) {
        stats.overload.inc(labels)
        continue
      }
      if (!response.ok || !response.headers.get('content-type')?.startsWith('text/event-stream')) {
        return { status: 'upstream_error' }
      }
      for await (const data of frames(response.body)) {
        if (data === '[DONE]') {
          if (!finished) return { status: 'partial', cost }
          await send('[DONE]')
          return { status: 'complete', cost }
        }
        const chunk = JSON.parse(data)
        if (!Array.isArray(chunk.choices) || chunk.error) throw Error('invalid frame')
        if (chunk.usage != null) {
          if (!finished && !chunk.choices.some((c) => c.finish_reason != null))
            throw Error('early usage')
          if (cost != null) throw Error('duplicate usage')
          const { prompt_tokens: input, completion_tokens: output } = chunk.usage
          if (![input, output].every((x) => Number.isSafeInteger(x) && x >= 0 && x <= 10000000))
            throw Error('usage')
          cost = input * provider.input + output * provider.output
        }
        if (chunk.choices.some((c) => c.finish_reason != null)) finished = true
        if (!started) {
          stats.first.observe(labels, (performance.now() - stats.start) / 1000)
          started = true
        }
        await send(JSON.stringify({ ...chunk, model: 'chat' }))
      }
      return { status: 'partial', cost }
    } catch {
      return { status: signal.aborted ? 'cancelled' : started ? 'partial' : 'upstream_error', cost }
    } finally {
      if (response?.body && !response.body.locked) await response.body.cancel().catch(() => {})
    }
  }
  return { status: 'overloaded', cost: 0 }
}
