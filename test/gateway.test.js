import test from 'node:test'
import assert from 'node:assert/strict'
import { relay } from '../src/stream.js'
import { digest, loadConfig } from '../src/config.js'

const provider = {
  id: 'primary',
  input: 2,
  output: 4,
  model: 'private-model',
  url: 'https://example.invalid/v1/chat/completions',
}
const tenant = { id: 'client', keyHash: digest('fixture'), daily: 1000, parallel: 5, rpm: 20 }
const env = {
  UPSTREAMS: JSON.stringify([provider]),
  TENANTS: JSON.stringify([tenant]),
  LEDGER_URL: 'redis://localhost:6379',
}

test('reject duplicate identities, tenant keys and invalid prices', () => {
  for (const tenants of [
    [tenant, tenant],
    [tenant, { ...tenant, id: 'other' }],
    [{ ...tenant, id: '{id}' }],
    [{ ...tenant, parallel: 0 }],
  ]) {
    assert.throws(() => loadConfig({ ...env, TENANTS: JSON.stringify(tenants) }))
  }
  for (const providers of [
    [provider, provider],
    [{ ...provider, input: -1 }],
    [{ ...provider, output: 0.01 }],
    [{ ...provider, url: provider.url + '?key=x' }],
  ]) {
    assert.throws(() => loadConfig({ ...env, UPSTREAMS: JSON.stringify(providers) }))
  }
})

const delta = { choices: [{ delta: { content: 'hello' } }], model: 'private-model' }
const finish = { choices: [{ finish_reason: 'stop' }] }
const usage = { choices: [], usage: { prompt_tokens: 10, completion_tokens: 4 } }
function response(...events) {
  return new Response(
    events.map((e) => 'data: ' + (typeof e === 'string' ? e : JSON.stringify(e)) + '\n\n').join(''),
    {
      headers: { 'content-type': 'text/event-stream' },
    },
  )
}
async function run(t, responses) {
  const calls = []
  const output = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url, options })
    return responses.shift()
  })
  const result = await relay({
    providers: [provider, { ...provider, id: 'backup' }],
    payload: { model: 'chat' },
    signal: new AbortController().signal,
    send: (data) => output.push(data),
    requestId: 'request',
    stats: { start: performance.now(), first: { observe() {} }, overload: { inc() {} } },
  })
  return { result, output, calls }
}

test('route to a secondary only on explicit overload and charge the reported usage', async (t) => {
  const { result, output, calls } = await run(t, [
    new Response(null, { status: 429 }),
    response(delta, finish, usage, '[DONE]'),
  ])
  assert.equal(calls.length, 2)
  assert.equal(JSON.parse(calls[1].options.body).model, 'private-model')
  assert.equal(calls[1].options.redirect, 'error')
  assert.equal(JSON.parse(output[0]).model, 'chat')
  assert.equal(output.at(-1), '[DONE]')
  assert.deepEqual(result, { status: 'complete', cost: 36 })
})

test('an overload-only chain consumes zero tokens', async (t) => {
  const { result } = await run(t, [
    new Response(null, { status: 503 }),
    new Response(null, { status: 429 }),
  ])
  assert.deepEqual(result, { status: 'overloaded', cost: 0 })
})

for (const [reason, frames] of [
  ['missing terminal marker', [delta, finish]],
  ['missing finish reason', [delta, '[DONE]']],
  ['invalid frame after output', [delta, 'invalid']],
  [
    'invalid accounting',
    [delta, finish, { ...usage, usage: { prompt_tokens: -1, completion_tokens: 2 } }, '[DONE]'],
  ],
  ['provider error', [delta, { error: 'untrusted', choices: [] }]],
]) {
  test(reason + ' leaves a partial stream without replay', async (t) => {
    const { result, output, calls } = await run(t, [
      response(...frames),
      response(finish, '[DONE]'),
    ])
    assert.equal(calls.length, 1)
    assert.equal(result.status, 'partial')
    assert.ok(!output.includes('[DONE]'))
  })
}

test('ambiguous upstream failure cannot trigger a second generation', async (t) => {
  const { calls, result, output } = await run(t, [new Response(null, { status: 500 })])
  assert.equal(calls.length, 1)
  assert.equal(output.length, 0)
  assert.equal(result.status, 'upstream_error')
})
