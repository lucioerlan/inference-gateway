import assert from 'node:assert/strict'

const endpoint = (replica) => 'http://127.0.0.1:' + (18081 + replica)
function request(replica, scenario) {
  return fetch(endpoint(replica) + '/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: 'Bearer demo-only', 'content-type': 'application/json' },
    signal: AbortSignal.timeout(10000),
    body: JSON.stringify({
      model: 'chat',
      messages: [{ role: 'user', content: scenario }],
      max_tokens: 8,
      stream: true,
    }),
  })
}

// Hold one slot on each replica. Read the first frames before applying pressure.
const active = await Promise.all([request(0, 'slow'), request(1, 'slow')])
for (const res of active) assert.equal(res.status, 200)
const excess = await Promise.all(Array.from({ length: 18 }, (_, i) => request(i % 2, 'normal')))
for (const res of excess) {
  assert.equal(res.status, 429)
  assert.deepEqual(await res.json(), { error: 'parallel' })
}
for (const res of active) assert.match(await res.text(), /data: \[DONE\]/)
console.log('Two active streams shared one tenant limit. Eighteen excess calls received 429.')
const retry = await request(1, 'retry')
assert.match(await retry.text(), /data: \[DONE\]/)
const partial = await request(0, 'drop')
assert.equal(partial.status, 200)
const events = await partial.text()
assert.match(events, /event: error/)
assert.match(events, /"code":"partial"/)
assert.doesNotMatch(events, /\[DONE\]/)
console.log('Pre-stream failover and mid-stream termination behaved as expected.')
