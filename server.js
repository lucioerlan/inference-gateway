import { createServer } from 'node:http'
import { once } from 'node:events'
import { pathToFileURL } from 'node:url'
import { Wallet, counters, route } from './gateway.js'

export function createGateway(credits = 100) {
  const wallet = new Wallet(credits)
  const metrics = counters()
  return createServer(async (req, res) => {
    function json(code, data) {
      res.writeHead(code, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(data))
    }
    if (req.method === 'GET' && req.url === '/metrics') {
      return json(200, { ...metrics, creditsAvailable: wallet.remaining })
    }
    if (req.method !== 'POST' || req.url !== '/stream') return json(404, { error: 'route' })
    if (req.headers['content-type']?.split(';')[0] !== 'application/json') {
      return json(415, { error: 'expected JSON' })
    }
    let body
    try {
      const chunks = []
      let size = 0
      for await (const chunk of req) {
        size += chunk.length
        if (size > 2048) return json(413, { error: 'body too large' })
        chunks.push(chunk)
      }
      body = JSON.parse(Buffer.concat(chunks))
    } catch {
      return json(400, { error: 'invalid JSON' })
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return json(400, { error: 'expected object' })
    const { scenario = 'normal', limit = 4 } = body
    if (!['normal', 'retry', 'truncated', 'error'].includes(scenario) ||
        !Number.isInteger(limit) || limit < 1 || limit > 16) return json(400, { error: 'invalid input' })
    const hold = wallet.reserve(limit)
    if (!hold) {
      metrics.rejected++
      return json(429, { error: 'insufficient credits' })
    }
    const controller = new AbortController()
    res.on('close', () => controller.abort())
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' })
    res.flushHeaders()
    try {
      for await (const event of route({ scenario, hold, signal: controller.signal, metrics })) {
        if (!res.write('data: ' + JSON.stringify(event) + '\n\n')) {
          await once(res, 'drain', { signal: controller.signal })
        }
      }
      res.end()
    } catch {
      res.destroy()
    }
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  createGateway().listen(8787, '127.0.0.1', () => console.log('Listening at http://127.0.0.1:8787'))
}
