# Inference Gateway

A multi-tenant gateway for streaming language models. It coordinates request admission across replicas, accounts for inference costs and preserves a single answer when a provider fails mid-stream.

[Request lifecycle](docs/design.md) · [Deployment and incident response](docs/operations.md) · [Helm chart](chart) · [Prometheus rules](deploy/alerts.yml)

```mermaid
flowchart LR
  C[Client] -->|Bearer token and JSON| G[Gateway replicas]
  G <-->|Reserve and settle| V[(Valkey)]
  G -->|Generation| P[Primary model]
  G -.->|429 or 503 before streaming| S[Secondary model]
  G -->|Server-sent events| C
  M[Prometheus] -->|Private admin port| G
  M --> R[Recording and alert rules]
```

## Two tenants, one overloaded endpoint

Take a provider named `local` that returns 429. The table shows how the gateway handles the same prompt under two credentials. Each row consumes a single admission ticket.

| Tenant | Approved order | Reservation | Outcome |
| --- | --- | --- | --- |
| Regional | `local` | Local price | HTTP 503 and zero debit |
| Flexible | `local`, `standby` | Higher of the two estimates | Stream from standby, settle at its price if usage arrives |

A third provider can be online and still receive neither request. The [route specification](docs/specs/tenant-routes.md) and [HTTP cases](test/tenant-routes.test.js) explain why the price estimate and dispatch share a plan.

## A reproducible failure scenario

Docker Compose starts two gateway containers, a shared Valkey ledger and a deterministic provider. The monitoring profile adds Prometheus. All published ports bind to loopback. Node.js 22 or 24 runs the verification client. No external model credentials are needed.

```sh
docker compose --profile monitoring up --build -d --wait
npm run demo
```

[The client](examples/demo.js) opens a slow stream on each replica before sending 18 additional requests. It checks that both replicas share the two-slot limit, that the excess requests receive HTTP 429, and that a dropped stream ends without a success marker. These assertions exercise correctness under contention. Hardware capacity and model throughput require separate measurements.

```sh
curl -N http://127.0.0.1:18081/v1/chat/completions \
  -H 'Authorization: Bearer demo-only' \
  -H 'Content-Type: application/json' \
  -d '{"model":"chat","stream":true,"max_tokens":8,"messages":[{"role":"user","content":"drop"}]}'
```

Change the first message to exercise each provider behavior.

| Message | Expected outcome |
| --- | --- |
| `normal` | Four deltas, finish reason, usage, then `[DONE]` |
| `retry` | Primary returns 503 and the secondary completes the stream |
| `slow` | The slot stays occupied while the provider emits four delayed deltas |
| `drop` | HTTP 200, two deltas, then an SSE error with code `partial` |

Inspect [Prometheus](http://127.0.0.1:19090) and [replica metrics](http://127.0.0.1:19091/metrics). Run `docker compose --profile monitoring down` to stop. The local ledger volume persists across restarts.

## HTTP contract

The public listener accepts a streaming subset of Chat Completions on port 8080. Use exactly the four JSON fields shown above. The gateway maps the logical model `chat` to the configured upstream model. Each message carries a text `content` and one of the roles `system`, `user` or `assistant`. Limits are 64 messages, 65,536 request bytes and 1–4,096 requested output tokens. Tools, media and provider overrides are unsupported.

Before output, errors are JSON. Quota denials distinguish `parallel`, `rate` and `budget`. Ledger failure and exhausted overload routes return 503. A deadline before output returns 504. After output, clients must inspect SSE events and treat a missing `[DONE]` as incomplete. A disconnect can prevent delivery of the error event.

## Engineering checks

```sh
npm ci --ignore-scripts
npm test
# Integration requires a disposable Valkey instance at TEST_REDIS_URL
TEST_REDIS_URL=redis://127.0.0.1:6379 npm run integration
helm lint ./chart --strict
```

The [integration suite](test/integration/cluster.test.js) exercises independent HTTP listeners and ledger connections in one process. The Compose client crosses process boundaries. [CI](.github/workflows/check.yml) also verifies the chart variants, Prometheus configuration and container build.

This implementation targets a single authoritative ledger and a trusted set of compatible model endpoints. Read the [cost assumptions](docs/design.md) and [deployment prerequisites](docs/operations.md) before routing sensitive traffic.
