import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { connectLedger } from '../../src/ledger.js'
import { digest, loadConfig } from '../../src/config.js'
import { gateway } from '../../src/http.js'
import { setTimeout as sleep } from 'node:timers/promises'

const host = '127.0.0.1'
const ledger = await connectLedger(process.env.TEST_REDIS_URL || 'redis://127.0.0.1:6379')
const ledger2 = await connectLedger(process.env.TEST_REDIS_URL || 'redis://127.0.0.1:6379')
const key = randomUUID()
const tenant = {
  id: randomUUID().slice(0, 12),
  parallel: 2,
  rpm: 50,
  daily: 10000,
  keyHash: digest(key),
}
const text = 'private input'
let mode = 'ok',
  backups = 0
const fake = createServer(async (req, res) => {
  for await (const _ of req) {
    /* consume the request */
  }
  if (req.url === '/backup') backups++
  if (mode === 'slow') await sleep(240)
  if (mode === 'timeout') await sleep(1800)
  if (mode === 'overload' && req.url === '/main') {
    res.writeHead(503)
    return res.end()
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  res.write('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n')
  if (mode === 'drop') return res.end()
  res.write('data: {"choices":[{"finish_reason":"stop"}]}\n\n')
  res.write('data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":2}}\n\n')
  res.end('data: [DONE]\n\n')
})
fake.listen(0, host)
await once(fake, 'listening')
const config = loadConfig({
  LEDGER_URL: 'local',
  ALLOW_HTTP: 'true',
  DEADLINE_MS: '1200',
  TENANTS: JSON.stringify([tenant]),
  UPSTREAMS: JSON.stringify(
    ['main', 'backup'].map((id) => ({
      id,
      input: 1,
      output: 2,
      model: 'test',
      url: 'http://' + host + ':' + fake.address().port + '/' + id,
    })),
  ),
})
const logs = []
const replicas = [ledger, ledger2].map((l) => gateway(config, l, (msg) => logs.push(msg)))
for (const r of replicas)
  for (const s of [r.http, r.admin]) {
    s.listen(0, host)
    await once(s, 'listening')
  }
function url(s) {
  return 'http://' + host + ':' + s.address().port
}
const body = {
  model: 'chat',
  messages: [{ role: 'user', content: text }],
  max_tokens: 8,
  stream: true,
}
async function send(n = 0, auth = key, request = body) {
  const response = await fetch(url(replicas[n].http) + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', authorization: 'Bearer ' + auth },
    body: JSON.stringify(request),
  })
  return { status: response.status, text: await response.text() }
}
after(() => {
  for (const x of replicas) {
    x.http.close()
    x.admin.close()
  }
  fake.close()
  ledger.close()
  ledger2.close()
})
test('two replicas share one concurrency limit under 20 concurrent requests', async () => {
  mode = 'slow'
  const results = await Promise.all(Array.from({ length: 20 }, (_, i) => send(i % 2)))
  assert.equal(results.filter((r) => r.status === 200).length, 2)
  assert.equal(results.filter((r) => r.status === 429 && r.text.includes('parallel')).length, 18)
  mode = 'ok'
  assert.match((await send()).text, /\[DONE\]/)
})
test('partial SSE stream never switches provider or fabricates completion', async () => {
  mode = 'drop'
  const result = await send()
  assert.equal(result.status, 200)
  assert.match(result.text, /partial/)
  assert.doesNotMatch(result.text, /\[DONE\]/)
  assert.equal(backups, 0)
})
test('only explicit pre-stream overload fails over', async () => {
  mode = 'overload'
  const result = await send()
  assert.match(result.text, /\[DONE\]/)
  assert.equal(backups, 1)
  assert.equal(JSON.parse(logs.at(-1)).charge, 7)
})
test('deadline is enforced before the first frame', async () => {
  mode = 'timeout'
  assert.equal((await send()).status, 504)
  assert.equal(JSON.parse(logs.at(-1)).status, 'timeout')
})
test('isolated budgets and idempotent settlement', async () => {
  const t = { ...tenant, id: randomUUID().slice(0, 12), daily: 20 }
  const hold = await ledger.admit(t, 18, 5000)
  assert.equal((await ledger2.admit(t, 3, 5000)).status, 'budget')
  assert.equal(await hold.commit(2), true)
  assert.equal(await hold.commit(0), false)
  assert.equal((await ledger2.admit(t, 19, 5000)).status, 'budget')
  assert.equal((await ledger2.admit(t, 18, 5000)).status, 'accepted')
})
test('expired leases release capacity but keep conservative debit', async () => {
  const t = { ...tenant, id: randomUUID().slice(0, 12), daily: 20, parallel: 1 }
  const first = await ledger.admit(t, 12, 90)
  await sleep(130)
  assert.equal(await first.commit(0), false)
  assert.equal((await ledger2.admit(t, 9, 1000)).status, 'budget')
  assert.equal((await ledger2.admit(t, 8, 1000)).status, 'accepted')
})
test('rejects unknown credentials and untrusted provider settings', async () => {
  assert.equal((await send(0, 'unknown')).status, 401)
  assert.equal((await send(0, key, { ...body, base_url: 'invalid' })).status, 400)
  assert.equal((await send(0, key, { ...body, max_tokens: -1 })).status, 400)
  assert.equal(
    (await send(0, key, { ...body, messages: [{ role: 'user', content: 'x'.repeat(68000) }] }))
      .status,
    413,
  )
})
test('no secrets in metrics or access logs and no public metrics endpoint', async () => {
  const r = replicas[0]
  const metrics = await (await fetch(url(r.admin) + '/metrics')).text()
  assert.match(metrics, /gateway_requests_total/)
  assert.equal((await fetch(url(r.http) + '/metrics')).status, 404)
  for (const value of [text, key, tenant.id]) assert.ok(!(logs.join('') + metrics).includes(value))
  r.drain()
  assert.equal((await fetch(url(r.admin) + '/ready')).status, 503)
  assert.equal((await send()).status, 503)
})
