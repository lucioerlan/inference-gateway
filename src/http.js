import { createServer } from 'node:http'
import { once } from 'node:events'
import { Registry, Counter, Histogram, Gauge } from '@prometheus-io/client'
import { digest } from './config.js'
import { relay } from './stream.js'

function instrumentation() {
  const registry = new Registry()
  const metric = (cls, name, help, labelNames = []) =>
    new cls({ name: 'gateway_' + name, help, labelNames, registers: [registry] })
  return {
    registry,
    active: metric(Gauge, 'in_flight', 'Active requests on this replica'),
    requests: metric(Counter, 'requests_total', 'Terminal outcomes', ['status']),
    first: metric(Histogram, 'first_event_seconds', 'Time until first provider event', [
      'provider',
    ]),
    overload: metric(Counter, 'overload_total', 'Upstream overload responses', ['provider']),
    charges: metric(Counter, 'charge_microusd_total', 'Ledger charges in micro-USD', ['source']),
    ledgerErrors: metric(Counter, 'ledger_errors_total', 'Ledger failures'),
  }
}

export function gateway(config, ledger, log = console.log) {
  const stats = instrumentation()
  let ready = true
  const admin = createServer(async (req, res) => {
    if (req.url === '/metrics') {
      res.setHeader('Content-Type', stats.registry.contentType)
      return res.end(await stats.registry.metrics())
    }
    res.statusCode =
      req.url === '/live' ? 200 : req.url === '/ready' ? (ready && ledger.ready ? 200 : 503) : 404
    res.end()
  })
  const http = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, async (req, res) => {
    function reject(code, status) {
      stats.requests.inc({ status })
      if (!res.headersSent) res.writeHead(code, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: status }))
    }
    if (!ready) return reject(503, 'draining')
    if (req.url !== '/v1/chat/completions' || req.method !== 'POST') return reject(404, 'not_found')
    const key = /^Bearer ([^ ]+)$/.exec(req.headers.authorization || '')?.[1]
    const tenant = key && config.tenants.get(digest(key))
    if (!tenant) return reject(401, 'unauthorized')
    if (req.headers['content-type']?.split(';')[0] !== 'application/json')
      return reject(415, 'content_type')
    let payload,
      size = 0
    try {
      const chunks = []
      for await (const chunk of req) {
        size += chunk.length
        if (size > 65536) return reject(413, 'too_large')
        chunks.push(chunk)
      }
      payload = JSON.parse(Buffer.concat(chunks))
      const { model, messages, max_tokens: limit, stream } = payload
      if (
        model !== 'chat' ||
        stream !== true ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 4096 ||
        !Array.isArray(messages) ||
        !messages.length ||
        messages.length > 64 ||
        messages.some(
          (m) =>
            !['system', 'user', 'assistant'].includes(m.role) ||
            typeof m.content !== 'string' ||
            Object.keys(m).length !== 2,
        ) ||
        Object.keys(payload).length !== 4
      )
        throw Error('bad request')
    } catch {
      return reject(400, 'invalid')
    }
    const controller = new AbortController()
    res.on('close', () => controller.abort())
    // Byte-based preflight estimate with a framing allowance. Settle against
    // the actual provider usage, including overruns, when it is available.
    // Bind the plan once. A reservation and every attempt share this exact set.
    const providers = config.plans.get(tenant.id)
    if (!providers?.length) return reject(503, 'route_unavailable')
    const estimate = Math.max(
      ...providers.map(
        (p) => (size + payload.messages.length * 32) * p.input + payload.max_tokens * p.output,
      ),
    )
    let ticket
    try {
      ticket = await ledger.admit(tenant, estimate, config.deadline + 10000)
    } catch {
      stats.ledgerErrors.inc()
      return reject(503, 'ledger_unavailable')
    }
    if (ticket.status !== 'accepted') return reject(429, ticket.status)
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(config.deadline)])
    stats.active.inc()
    const start = performance.now()
    let outcome = { status: 'upstream_error' }
    const send = async (data) => {
      signal.throwIfAborted()
      if (!res.headersSent)
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-store',
          'x-accel-buffering': 'no',
          'x-request-id': ticket.id,
        })
      if (!res.write('data: ' + data + '\n\n')) await once(res, 'drain', { signal })
    }
    try {
      outcome = await relay({
        providers,
        payload,
        signal,
        send,
        stats: { ...stats, start },
        requestId: ticket.id,
      })
      if (outcome.status === 'cancelled' && !controller.signal.aborted) outcome.status = 'timeout'
    } catch {
      outcome.status = 'upstream_error'
    } finally {
      const { status, cost } = outcome
      const charge = cost ?? estimate
      try {
        if (await ticket.commit(charge))
          stats.charges.inc({ source: cost == null ? 'estimate' : 'reported' }, charge)
        else stats.ledgerErrors.inc()
      } catch {
        stats.ledgerErrors.inc()
      }
      stats.requests.inc({ status })
      stats.active.dec()
      log(
        JSON.stringify({
          id: ticket.id,
          status,
          charge,
          duration_ms: Math.round(performance.now() - start),
        }),
      )
      if (!res.destroyed) {
        if (!res.headersSent) {
          res.writeHead(status === 'timeout' ? 504 : status === 'overloaded' ? 503 : 502, {
            'content-type': 'application/json',
          })
          res.end(JSON.stringify({ error: status }))
        } else if (status !== 'complete') {
          res.end('event: error\ndata: ' + JSON.stringify({ error: { code: status } }) + '\n\n')
        } else res.end()
      }
    }
  })
  return {
    http,
    admin,
    drain() {
      ready = false
    },
  }
}
