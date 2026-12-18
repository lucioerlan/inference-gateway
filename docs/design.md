# Request lifecycle and failure model

## One admission decision per tenant

[HTTP admission](../src/http.js) validates the bearer digest and request shape before contacting a model. Each request gets a random ticket. Its tenant determines the prefix of the four Valkey keys used by the [Lua scripts](../src/ledger.js).

| Key | State | Lifetime |
| --- | --- | --- |
| active | Sorted set of ticket IDs scored by expiry | Expired entries removed on admission |
| daily | Hash of UTC day to integer microdollars | Three days after the last reservation |
| rate | Hash of UTC minute to accepted count | Two minutes after the last reservation |
| ticket | UTC day of admission | Provider deadline plus ten seconds |

One script reads server time, clears expired leases, checks concurrency, money and rate in order, and writes the reservation. No application-level read-modify-write crosses the network. The fixed minute window permits a burst across a minute boundary. Admission denials consume no quota. An accepted call consumes a rate slot even if its provider rejects it.

A second script adjusts the original UTC day by the difference between the final cost and the reservation, releases the active slot and deletes the ticket. A repeated settlement finds no ticket. A request crossing midnight still updates the day on which it started. A replica crash leaves its debit in place and its slot expires. The lease bounds abandoned work, though a stalled or partitioned provider may continue generating after local cancellation.

## What a budget means

Each provider has positive integer prices per token in micro-USD. One dollar equals 1,000,000 micro-USD. Admission reserves the largest estimate across eligible providers.

```text
input allowance = raw JSON bytes + 32 × message count
reserve = max(input allowance × input price + max_tokens × output price)
reported = prompt_tokens × input price + completion_tokens × output price
```

For a 160-byte request with one message and a cap of 64 tokens, prices of 1 and 2 reserve 320 micro-USD. Reported usage of 35 input and 18 output tokens settles to 71 and releases 249. If all routes explicitly reject the request with 429 or 503, settlement releases the entire debit. A missing usage report retains the estimate. Reported overruns are recorded even if they push the tenant above its limit.

The byte allowance approximates tokenization. Providers can add hidden prompts, round prices, apply caching rates or bill unsuccessful generations. Reconcile with provider invoices and configure independent spending controls. Transient ledger loss, eviction or failover to stale storage can lose reservations. A single Valkey primary with durable storage and an appropriate recovery objective is an operational dependency. Production accounting needs an independent durable reconciliation stream.

## Why streams stay on one route

[The relay](../src/stream.js) only tries the next configured endpoint after an explicit 429 or 503. A network failure after a request was sent leaves execution ambiguous. Replaying could charge for two generations. Any emitted output also belongs to one generation, so partial output never gets spliced to another answer.

Network chunks can split a UTF-8 sequence or a line delimiter. The decoder preserves state between chunks. The frame reader accepts LF and CRLF boundaries, joins multiline data and discards unterminated input. The limits are 128 KiB per event and 4 MiB per decoded stream. Completion requires both a finish reason and the provider's final marker. The downstream writer waits for drain under backpressure. Disconnects and the shared model deadline interrupt pending work.

## Boundary conditions

An admission timeout fails closed. A settlement timeout can leave the caller uncertain about the final debit. The ledger error counter records that ambiguity. Prometheus charge counters include acknowledged settlements and omit reservations left by crashed processes. Keep provider labels bounded and preserve the request ID when escalating incidents.
