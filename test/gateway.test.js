import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createGateway } from '../server.js'
import { route, Wallet, counters } from '../gateway.js'

async function open(t, credits) {
  const server = createGateway(credits).listen(0, '127.0.0.1')
  t.after(() => server.close())
  await once(server, 'listening')
  const base = 'http://127.0.0.1:' + server.address().port
  return {
    send: body => fetch(base + '/stream', {
      method: 'POST', headers: {'content-type':'application/json'}, body: JSON.stringify(body)
    }),
    stats: () => fetch(base + '/metrics').then(r => r.json())
  }
}

for (const [scenario, limit, provider, status, count] of [
  ['normal', 4, 'primary', 'complete', 4], ['retry', 4, 'backup', 'complete', 4],
  ['truncated', 4, 'primary', 'partial', 2], ['error', 4, 'primary', 'partial', 2],
  ['normal', 2, 'primary', 'limit', 2]
]) {
  test(scenario + ' yields ' + status, async t => {
    const {send, stats} = await open(t)
    const response = await send({scenario,limit})
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type'), /event-stream/)
    const events = (await response.text()).trim().split('\n\n').map(line => JSON.parse(line.slice(6)))
    assert.deepEqual(events.pop(), {type:'finish', status, provider})
    assert.equal(events.length, count)
    assert.ok(events.every(e => e.provider === provider && e.type === 'delta'))
    assert.equal(events.map(e=>e.text).join(''), count === 2 ? 'The answer' : 'The answer is 42.')
    const m = await stats()
    assert.equal(m.runs[status],1)
    assert.equal(m.creditsAvailable,100-count)
  })
}
test('overlapping requests cannot overspend', async t => {
  const {send,stats} = await open(t,4)
  const responses = await Promise.all([send({}),send({})])
  assert.deepEqual(responses.map(r=>r.status).sort(),[200,429])
  await Promise.all(responses.map(r=>r.text()))
  assert.equal((await stats()).creditsAvailable,0)
})
test('malformed parameters spend nothing', async t => {
  const {send,stats} = await open(t,4)
  for (const body of [null,[],{scenario:'unknown'},{limit:0},{limit:2.5},{limit:17}]) {
    assert.equal((await send(body)).status,400)
  }
  assert.equal((await stats()).creditsAvailable,4)
})
test('cancelled consumer refunds only the unused reservation', async () => {
  const w = new Wallet(4), metrics = counters()
  const controller = new AbortController()
  for await (const e of route({hold:w.reserve(4),signal:controller.signal,metrics})) {
    assert.equal(e.type, 'delta')
    controller.abort()
  }
  assert.equal(w.remaining,3)
  assert.equal(metrics.runs.cancelled,1)
})
test('failure of both providers produces one terminal event', async () => {
  const w = new Wallet(4), metrics = counters()
  async function* offline() {throw Error('offline')}
  const events = await Array.fromAsync(route({
    hold:w.reserve(4),signal:new AbortController().signal,metrics,providerStream:offline
  }))
  assert.deepEqual(events,[{type:'finish',provider:'backup',status:'unavailable'}])
  assert.equal(w.remaining,4)
})
