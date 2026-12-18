import { loadConfig } from './config.js'
import { connectLedger } from './ledger.js'
import { gateway } from './http.js'
let config
try {
  config = loadConfig()
} catch {
  console.error(
    'Invalid gateway configuration. Check TENANTS, UPSTREAMS, LEDGER_URL and DEADLINE_MS.',
  )
  process.exit(1)
}
const ledger = await connectLedger(config.ledgerURL).catch(() => {
  console.error('Invalid ledger connection configuration.')
  process.exit(1)
})
const service = gateway(config, ledger)
service.http.listen(8080, '0.0.0.0')
service.admin.listen(9090, '0.0.0.0')
function shutdown() {
  service.drain()
  setTimeout(() => process.exit(1), config.deadline + 6000).unref()
  service.http.close(() => {
    ledger.close()
    service.admin.close()
  })
}
process.once('SIGINT', shutdown)
process.once('SIGTERM', shutdown)
