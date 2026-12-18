# LLM Gateway Lab

A stream can stop halfway through a sentence and still have an HTTP 200 response. How should a gateway report the outcome? When is it safe to switch providers? What happens to the reserved budget?

This small Node.js lab explores those questions with two deterministic providers running in memory. It uses no API keys, network model calls, dependencies or training data. The answer is deliberately fixed so a missing fragment is easy to spot.

## Run the experiment

Use Node.js 22 or later. No installation step is needed.

```sh
npm test
npm run demo
```

The demo starts a loopback server on a temporary port, runs four requests, prints the counters and stops.

```text
normal 200 primary complete "The answer is 42."
retry 200 backup complete "The answer is 42."
truncated 200 primary partial "The answer"
error 200 primary partial "The answer"
```

Both a quiet end of stream and an explicit provider failure produce a partial result once the first fragment has been sent. The caller can preserve the incomplete text and offer a retry without appending a second answer to the first.

## Try the HTTP interface

Run `npm start` in one terminal. In another, try the following commands.

```sh
curl -N http://127.0.0.1:8787/stream \
  -H 'Content-Type: application/json' \
  -d '{"scenario":"truncated","limit":4}'
curl http://127.0.0.1:8787/metrics
```

```text
data: {"type":"delta","text":"The","provider":"primary"}

data: {"type":"delta","text":" answer","provider":"primary"}

data: {"type":"finish","provider":"primary","status":"partial"}
```

| Input | Default | Meaning |
| --- | --- | --- |
| `scenario` | `normal` | `retry` fails before output, `truncated` closes silently, `error` throws after two fragments |
| `limit` | 4 | Integer from 1 to 16. Each emitted fragment costs one simulated credit |

A limit of two produces the same short text as a truncated connection but ends with `limit`. The distinction matters for diagnostics.

## Control flow

```mermaid
flowchart LR
  A[Request] --> B{Reserve credits}
  B -->|Denied| C[HTTP 429]
  B -->|Granted| P[Primary]
  P -->|Failure before output| F[Backup]
  P --> S[Stream]
  F --> S
  S --> E{Terminal event}
  E -->|Received| T[Complete]
  E -->|Missing after output| U[Partial]
  T --> M[Settle credits and metrics]
  U --> M
```

- The wallet starts with 100 credits shared by the process. Reservation happens before the first asynchronous provider call. Unused credits return on settlement, including cancellation.
- A provider can be replaced only before the first fragment. If neither provider can start, the final status is `unavailable`.
- A disconnected client cannot receive a terminal event. The server records `cancelled` and the client should treat a missing terminal event as incomplete.
- Metrics count outcomes and simulated costs. No prompt or generated text is logged by the server.

## Limits of the model

The providers expose an internal async iterator. The HTTP API uses a custom Server-Sent Events format. A real adapter needs provider-specific terminal events, deadlines, backpressure handling and an idempotent accounting store. Fragments have no fixed relationship to tokens or actual prices.

The demo client buffers events for concise output. Use `curl -N` to watch delivery. This is a local teaching project with no authentication or persistent storage. Keep it on loopback.

## Where to read next in the code

[Routing and accounting](gateway.js) · [HTTP transport](server.js) · [Integration tests](test/gateway.test.js)
