import { once } from 'node:events'
import { createServer } from 'node:http'
import assert from 'node:assert/strict'
import test from 'node:test'
import { digest, loadConfig } from '../src/config.js'
import { gateway } from '../src/http.js'

const accounts = (id, routes) => ({
  id, keyHash: digest(id), parallel: 2, rpm: 10, daily: 1000, routes,
})
function config(tenants, strict, origin = 'https://fixture.invalid') {
  const upstreams = ['global', 'local', 'standby'].map((id, i) => ({
    id, url: origin + '/' + id, model: 'chat',
    input: [100, 1, 2][i], output: [100, 2, 5][i],
  }))
  return loadConfig({
    LEDGER_URL: 'unused', ALLOW_HTTP: 'true', REQUIRE_TENANT_ROUTES: strict,
    TENANTS: JSON.stringify(tenants), UPSTREAMS: JSON.stringify(upstreams),
  })
}

test('omission has a compatibility mode, explicit invalid plans always fail', () => {
  const tenant = accounts('viewer')
  assert.deepEqual(config([tenant]).plans.get('viewer').map((p) => p.id), [
    'global', 'local', 'standby',
  ])
  assert.throws(() => config([tenant], 'true'), /tenant routes/)
  assert.throws(() => config([tenant], 'yes'), /route mode/)
  for (const bad of [null, [], 'local', [1], ['typo'], ['local', 'local']]) {
    assert.throws(() => config([accounts('viewer', bad)]), /tenant routes/)
  }
})

async function listen(t, server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise((resolve) => server.close(resolve)))
  return 'http://127.0.0.1:' + server.address().port
}

test('each credential binds price, failover and settlement across the HTTP boundary', async (t) => {
  const calls = [], reservations = [], debits = []
  const origin = await listen(t, createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    calls.push(req.url)
    if (req.url === '/local') {
      res.writeHead(429)
      return res.end()
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n')
    res.write('data: {"choices":[{"finish_reason":"stop"}]}\n\n')
    res.end('data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":2}}\n\ndata: [DONE]\n\n')
  }))
  const policy = config([
    accounts('regional', ['local']),
    accounts('flexible', ['local', 'standby']),
  ], 'true', origin)
  const app = gateway(policy, {
    async admit(tenant, amount) {
      reservations.push({ tenant, amount })
      if (amount > tenant.daily) return { status: 'budget' }
      return { id: 'ticket', status: 'accepted', commit: (cost) => Boolean(debits.push(cost)) }
    },
  }, () => {})
  const url = await listen(t, app.http)
  const body = JSON.stringify({
    model: 'chat', stream: true, max_tokens: 5, messages: [{ role: 'user', content: 'λ' }],
  })
  const send = (tenant) => fetch(url + '/v1/chat/completions', {
    method: 'POST',
    body,
    headers: {
      'content-type': 'application/json', authorization: 'Bearer ' + tenant, 'x-provider': 'global',
    },
  })
  const first = await send('regional')
  assert.equal(first.status, 503)
  assert.deepEqual(await first.json(), { error: 'overloaded' })
  assert.deepEqual(calls, ['/local'])
  assert.deepEqual(debits, [0])
  const second = await send('flexible')
  assert.equal(second.status, 200)
  assert.match(await second.text(), /\[DONE\]/)
  assert.deepEqual(calls, ['/local', '/local', '/standby'])
  assert.deepEqual(debits, [0, 16])
  const input = Buffer.byteLength(body) + 32
  assert.deepEqual(reservations.map((r) => r.amount), [input + 10, 2 * input + 25])
  assert.deepEqual(Object.keys(reservations[0].tenant).sort(), ['daily', 'id', 'parallel', 'rpm'])
})
