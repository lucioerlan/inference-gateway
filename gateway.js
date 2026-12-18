import { setTimeout as sleep } from 'node:timers/promises'

/** One simulated credit per emitted text fragment. No tokenizer or real billing. */
export class Wallet {
  constructor(credits) {
    this.remaining = credits
  }

  reserve(limit) {
    if (this.remaining < limit) return null
    this.remaining -= limit
    let used = 0
    let settled = false
    return {
      consume() {
        if (settled || used >= limit) return false
        used++
        return true
      },
      settle: () => {
        if (!settled) this.remaining += limit - used
        settled = true
        return used
      }
    }
  }
}

export async function* simulate(provider, scenario, signal) {
  if (provider === 'primary' && scenario === 'retry') throw Error('offline')
  const answer = ['The', ' answer', ' is', ' 42.']
  for (const [i, text] of answer.entries()) {
    await sleep(12, undefined, { signal })
    if (i === 2 && scenario === 'truncated') return
    if (i === 2 && scenario === 'error') throw Error('disconnected')
    yield { type: 'text', text }
  }
  yield { type: 'end' }
}

/**
 * Commit to the first provider that produces output.
 * A closed iterator without an end marker is a partial answer.
 */
export async function* route({ providerStream = simulate, scenario, hold, signal, metrics }) {
  let emitted = false
  let status = 'cancelled'
  let provider = 'primary'
  const start = performance.now()
  try {
    for (provider of ['primary', 'backup']) {
      try {
        for await (const part of providerStream(provider, scenario, signal)) {
          signal.throwIfAborted()
          if (part.type === 'end') {
            status = 'complete'
            yield { type: 'finish', status, provider }
            return
          }
          if (part.type !== 'text' || typeof part.text !== 'string') throw Error('unknown event')
          if (!hold.consume()) {
            status = 'limit'
            yield { type: 'finish', status, provider }
            return
          }
          emitted = true
          yield { type: 'delta', text: part.text, provider }
        }
      } catch (err) {
        if (signal.aborted) return
        if (!emitted && provider === 'primary') continue
      }
      if (signal.aborted) return
      if (!emitted && provider === 'primary') continue
      status = emitted ? 'partial' : 'unavailable'
      yield { type: 'finish', provider, status }
      return
    }
  } finally {
    const spent = hold.settle()
    metrics.runs[status]++
    metrics.creditsSpent += spent
    metrics.lastDurationMs = Math.round(performance.now() - start)
  }
}

export function counters() {
  return {
    runs: { complete: 0, partial: 0, cancelled: 0, unavailable: 0, limit: 0 },
    creditsSpent: 0, rejected: 0, lastDurationMs: null
  }
}
