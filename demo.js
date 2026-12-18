import { createGateway } from './server.js'
import { once } from 'node:events'

const server = createGateway().listen(0, '127.0.0.1')
await once(server, 'listening')
const base = 'http://127.0.0.1:' + server.address().port
try {
  for (const scenario of ['normal', 'retry', 'truncated', 'error']) {
    const response = await fetch(base + '/stream', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({scenario})
    })
    const events = (await response.text()).trim().split('\n\n').map(line => JSON.parse(line.slice(6)))
    const finish = events.at(-1)
    const status = finish.type === 'finish' ? finish.status : 'partial'
    console.log(scenario, response.status, finish.provider, status, JSON.stringify(events.map(e => e.text).join('')))
  }
  console.log(await (await fetch(base + '/metrics')).json())
} finally {
  server.close()
}
