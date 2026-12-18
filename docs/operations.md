# Deployment and incident response

## Local Kubernetes

Use a dedicated kind cluster and an explicit context. The script creates a fresh namespace, a disposable ledger, a simulated model server, a demo Secret and a two-replica Helm release. The demo Secret contains a published test credential. Never reuse that credential for a real endpoint.

```sh
kind create cluster --name inference
docker build --provenance=false -t inference-gateway:2.0.0 .
kind load docker-image inference-gateway:2.0.0 --name inference
./scripts/sandbox.sh kind-inference
kubectl --context kind-inference -n inference-demo port-forward service/gateway 18081:8080 19091:9090
```

Use the README curl request for one replica. For the full verification client, forward one gateway pod to ports 18081 and 19091 and a different pod to ports 18082 and 19092. Run `npm run demo` from the repository root. Remove the disposable cluster with `kind delete cluster --name inference`. A successful port-forward checks the application path. Check east-west restrictions separately using a network-policy-aware CNI.

## Deploy with Helm

Build and publish the image in your registry. Use an immutable image tag and supply a pre-existing Secret named `gateway-runtime` in the release namespace. A secret manager can supply the three environment entries below. Keep their contents out of Helm arguments, release history and shell history.

| Secret key | Contents |
| --- | --- |
| TENANTS | JSON array of unique tenant objects with `id`, SHA-256 hex `keyHash`, `parallel`, `rpm` and `daily` in micro-USD |
| UPSTREAMS | Ordered array of one to four objects with `id`, HTTPS `url`, `model`, optional bearer `key`, integer `input` and `output` prices |
| LEDGER_URL | Connection URI for the authoritative Valkey instance, preferably authenticated TLS with `rediss:` |

Use random high-entropy bearer tokens. SHA-256 here is a lookup digest for random tokens. Treat the entire Secret as privileged. To rotate credentials, update the Secret and roll the deployment. During a rolling update old and new keys can coexist briefly across pods. Revoke compromised credentials at the ingress immediately.

```sh
helm upgrade --install gateway ./chart -n inference \
  --set image.repository=registry.example.org/platform/inference-gateway \
  --set-string image.tag=2.0.0 \
  --set autoscaling.enabled=true \
  --set 'networkPolicy.providerCidrs[0]=192.0.2.8/32' \
  --wait --timeout 5m
```

The registry and CIDR above are reserved examples. Replace both. The default policy permits DNS, same-namespace ledger pods labeled `gateway-ledger=true` on TCP 6379 and configured HTTPS CIDRs on TCP 443. External ledger endpoints, custom DNS and sidecars need matching egress rules. Use an egress proxy with a fixed address when provider addresses rotate. Keep `allowHttp` off outside the local fixture. Restrict permissions to set pod labels in the namespace.

Only pods labeled `gateway-client=true` in the release namespace may reach port 8080 through the default policy. Terminate TLS at a trusted reverse proxy, disable response buffering, cap incoming connections and set the idle timeout above the provider deadline. Keep 9090 private. The chart disables service-account token mounting, drops capabilities and uses a read-only filesystem. Network policies require enforcement by the cluster network layer.

The HorizontalPodAutoscaler requires resource metrics. CPU can stay low while streams accumulate. Compare `gateway_in_flight` and first-event latency with per-replica memory before raising limits. Autoscaling replicas leaves tenant quotas unchanged. A SIGTERM marks the process unready and stops new connections while outstanding streams drain.

## Restrict destinations without changing tenant keys

Add `"routes":["local","standby"]` to one entry in `TENANTS`. Both strings must exactly match provider IDs. Their order determines failover. Omitted lists use every provider in upstream order unless `REQUIRE_TENANT_ROUTES=true`. A null, empty, unknown or repeated route always fails startup.

1. Upgrade all replicas to the route-aware image with the existing Secret. Previous versions ignore route lists. Keep restricted traffic paused until the new policy is active everywhere.
2. Prepare a versioned Secret with explicit destinations for **every** tenant. Confirm where each upstream actually processes data. Names alone do not establish geography.
3. Change `existingSecret` and set `requireTenantRoutes=true` in the same Helm upgrade. Wait for the old pods to terminate. Verify one restricted and one flexible account against a controlled overloaded provider.
4. Resume traffic once the destinations and debits match. To revert, keep a route-aware image and a previously reviewed restricted Secret. Rolling back to a build that ignores routes can widen access.

The process reads its plan at startup. A Secret update alone leaves running pods unchanged. NetworkPolicy enforces the pod's combined egress set. Use separate deployments and credentials for tenants that require hard infrastructure isolation.

## Observe and recover

Set `monitor.enabled=true` when the Prometheus Operator CRDs exist. Configure `monitor.labels` for the operator selector. Label scraper pods `gateway-scraper=true` and set `monitor.scraperNamespace` if they run elsewhere. Load [the rules](../deploy/alerts.yml) in Prometheus or use their groups in a PrometheusRule. Test thresholds against observed traffic before paging anyone.

| Signal | Triage |
| --- | --- |
| Readiness fails, liveness succeeds | Check Valkey reachability, authentication, TLS and capacity. Preserve the ledger. |
| Ledger errors increase | Look for lease expiry, failed writes, memory pressure or excessive latency. Reconcile debits before restoring traffic. |
| Partial responses rise | Compare provider termination markers with ingress timeouts. Do not automatically replay partial output. |
| Budget rejections surge | Compare configured token prices with billing, estimate share and recent upstream failures. Review the tenant policy before raising it. |
| Overload events spike | Inspect upstream quotas and backup capacity. Adding gateway pods alone cannot increase model capacity. |

Query first-event latency by provider with `histogram_quantile(0.95, sum by (le, provider) (rate(gateway_first_event_seconds_bucket[5m])))`. The recording rule `gateway:estimated_usd_per_hour:rate15m` separates estimated and reported settlement sources. Logs include request ID, outcome, charge and duration for admitted calls. Avoid collecting payloads or authorization headers at the reverse proxy.

Keep Valkey eviction disabled and monitor available memory. Maintain recoverable snapshots and an append-only log according to the acceptable loss window. A stale restore can reopen spent budgets. Pause admission during recovery, compare the restored period with upstream billing and verify an isolated tenant before reopening access.
