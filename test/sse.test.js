import test from 'node:test'
import assert from 'node:assert/strict'
import { frames } from '../src/stream.js'
import { loadConfig, digest } from '../src/config.js'

test('split UTF-8 sequences, comments, multiline SSE and incomplete final frames', async () => {
  const wire = new TextEncoder().encode(
    ': heartbeat\r\n\r\ndata: olá\r\ndata: mundo\r\n\r\ndata: lost',
  )
  const body = new ReadableStream({
    start(c) {
      for (const octet of wire) c.enqueue(Uint8Array.of(octet))
      c.close()
    },
  })
  assert.deepEqual(await Array.fromAsync(frames(body)), ['olá\nmundo'])
})
test('no HTTP upstream unless the local fixture flag is set', () => {
  const env = {
    LEDGER_URL: 'example',
    TENANTS: JSON.stringify([
      { id: 't', parallel: 1, rpm: 10, daily: 100, keyHash: digest('example') },
    ]),
    UPSTREAMS: JSON.stringify([
      { id: 'a', url: 'http://localhost/chat', model: 'chat', input: 1, output: 1 },
    ]),
  }
  assert.throws(() => loadConfig(env), /HTTPS/)
  assert.equal(loadConfig({ ...env, ALLOW_HTTP: 'true' }).providers.length, 1)
})

test('an entire oversized frame in one network chunk is rejected', async () => {
  const body = new Response('data: ' + 'x'.repeat(128 * 1024) + '\n\n').body
  await assert.rejects(Array.fromAsync(frames(body)), /oversized event/)
})
