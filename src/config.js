import { createHash } from 'node:crypto'

export function digest(value) {
  return createHash('sha256').update(value).digest('hex')
}

export function loadConfig(env = process.env) {
  const providers = JSON.parse(env.UPSTREAMS || '[]')
  const accounts = JSON.parse(env.TENANTS || '[]')
  const deadline = Number(env.DEADLINE_MS ?? 30000)
  const valid = (v, max) => Number.isSafeInteger(v) && v > 0 && v <= max
  if (!valid(deadline, 120000) || deadline < 100) throw Error('invalid deadline')
  if (
    !Array.isArray(accounts) ||
    !Array.isArray(providers) ||
    !providers.length ||
    providers.length > 4 ||
    !accounts.length
  )
    throw Error('empty configuration')
  const names = new Set()
  for (const p of providers) {
    const url = new URL(p.url)
    if (
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !(url.protocol === 'https:' || (env.ALLOW_HTTP === 'true' && url.protocol === 'http:'))
    ) {
      throw Error('upstreams require HTTPS and credentials must be separate')
    }
    if (
      typeof p.id !== 'string' ||
      typeof p.model !== 'string' ||
      (p.key != null && typeof p.key !== 'string') ||
      !/^[a-z0-9-]{1,30}$/.test(p.id) ||
      names.has(p.id) ||
      !p.model ||
      !valid(p.input, 100000) ||
      !valid(p.output, 100000)
    )
      throw Error('invalid provider')
    names.add(p.id)
  }
  const tenants = new Map()
  names.clear()
  for (const t of accounts) {
    if (
      typeof t.id !== 'string' ||
      typeof t.keyHash !== 'string' ||
      !/^[a-z0-9-]{1,32}$/.test(t.id) ||
      names.has(t.id) ||
      !/^[a-f0-9]{64}$/.test(t.keyHash) ||
      tenants.has(t.keyHash) ||
      !valid(t.rpm, 100000) ||
      !valid(t.parallel, 1000) ||
      !valid(t.daily, 1000000000000)
    )
      throw Error('invalid tenant')
    names.add(t.id)
    tenants.set(t.keyHash, t)
  }
  if (!env.LEDGER_URL) throw Error('missing ledger')
  return { providers, tenants, deadline, ledgerURL: env.LEDGER_URL }
}
