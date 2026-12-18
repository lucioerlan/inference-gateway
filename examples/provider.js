import { createServer } from 'node:http'
import { setTimeout as wait } from 'node:timers/promises'
createServer(async (req, res) => {
  let raw = ''
  for await (const chunk of req) raw += chunk
  if (req.method !== 'POST') return res.writeHead(405).end()
  let mode
  try {
    mode = JSON.parse(raw).messages[0].content
  } catch {
    return res.writeHead(400).end()
  }
  if (mode === 'retry' && req.url === '/primary') return res.writeHead(503).end()
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  const emit = (data) => res.write('data: ' + JSON.stringify(data) + '\n\n')
  for (const [i, part] of ['The', ' answer', ' is', ' 42.'].entries()) {
    await wait(mode === 'slow' ? 500 : 20)
    if (mode === 'drop' && i === 2) return res.end()
    emit({ choices: [{ index: 0, delta: { content: part }, finish_reason: null }] })
  }
  emit({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
  emit({ choices: [], usage: { prompt_tokens: 3, completion_tokens: 4 } })
  res.end('data: [DONE]\n\n')
}).listen(9080, '0.0.0.0')
