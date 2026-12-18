import { createClient } from 'redis'
import { randomUUID } from 'node:crypto'

// Atomic admission. All keys for one tenant share a Redis Cluster hash slot.
// Money is integer micro-USD. A crashed replica leaves a conservative charge.
const reserve = `
local now = redis.call('TIME')
local ms = now[1] * 1000 + math.floor(now[2] / 1000)
local period = math.floor(ms / 86400000)
local window = math.floor(ms / 60000)
local active, ledger, rate, ticket = unpack(KEYS)
local id, slots, daily, rpm, amount, lease = unpack(ARGV)
redis.call('ZREMRANGEBYSCORE', active, '-inf', ms)
if redis.call('ZCARD',active) >= tonumber(slots) then return {'parallel'} end
local used = tonumber(redis.call('HGET',ledger,period) or '0')
if used + tonumber(amount) > tonumber(daily) then return {'budget'} end
local count = tonumber(redis.call('HGET',rate,window) or '0')
if count >= tonumber(rpm) then return {'rate'} end
redis.call('HINCRBY',ledger,period,amount)
-- Keep the current and previous UTC day even across sparse traffic.
for _,day in ipairs(redis.call('HKEYS',ledger)) do
  if tonumber(day) < period-1 then redis.call('HDEL',ledger,day) end
end
redis.call('EXPIRE',ledger,259200)
redis.call('HINCRBY',rate,window,1)
for _,minute in ipairs(redis.call('HKEYS',rate)) do
  if tonumber(minute) < window then redis.call('HDEL',rate,minute) end
end
redis.call('EXPIRE',rate,120)
redis.call('ZADD',active,ms+tonumber(lease),id)
-- A rolling deployment may introduce a shorter deadline. Never truncate
-- another pod's longer lease by reducing the lifetime of the entire set.
if redis.call('PTTL',active) < tonumber(lease) then
  redis.call('PEXPIRE',active,tonumber(lease)*2)
end
redis.call('SET',ticket,period,'PX',lease)
return {'accepted'}
`

// Deleting the ticket and adjusting the ledger in one operation makes
// retries of settlement idempotent even when network acknowledgement is lost.
const settle = `
local period = redis.call('GET',KEYS[4])
if not period then return 0 end
redis.call('HINCRBY',KEYS[2],period,ARGV[2])
redis.call('ZREM',KEYS[1],ARGV[1])
redis.call('DEL',KEYS[4])
return 1
`

export async function connectLedger(url) {
  const redis = createClient({
    url,
    disableOfflineQueue: true,
    socket: { connectTimeout: 3000, reconnectStrategy: (n) => Math.min(250 * (n + 1), 3000) },
  })
  redis.on('error', () => console.error(JSON.stringify({ event: 'ledger_disconnected' })))
  await redis.connect()
  const evaluate = (script, keys, args) =>
    redis.withCommandOptions({ timeout: 1500 }).eval(script, { keys, arguments: args.map(String) })
  return {
    get ready() {
      return redis.isReady
    },
    close() {
      redis.destroy()
    },
    async admit(tenant, amount, leaseMs) {
      const id = randomUUID()
      const prefix = 'ig:{' + tenant.id + '}:'
      const keys = ['active', 'daily', 'rate', 'ticket:' + id].map((key) => prefix + key)
      const [status] = await evaluate(reserve, keys, [
        id,
        tenant.parallel,
        tenant.daily,
        tenant.rpm,
        amount,
        leaseMs,
      ])
      if (status !== 'accepted') return { status }
      return {
        id,
        status,
        async commit(cost) {
          if (!Number.isSafeInteger(cost) || cost < 0) throw Error('invalid charge')
          return (await evaluate(settle, keys, [id, cost - amount])) === 1
        },
      }
    },
  }
}
