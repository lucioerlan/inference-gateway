#!/usr/bin/env bash
set -euo pipefail
# Uses only an explicitly selected local kind cluster.
context="${1:?Pass the name of a kind context}"
[[ "$context" == kind-* ]] || { echo 'Only a local kind context is supported' >&2; exit 2; }
namespace=inference-demo
kubectl --context "$context" create namespace "$namespace"
k=(kubectl --context "$context" -n "$namespace")
"${k[@]}" create deployment store --image=valkey/valkey:9.1-alpine
"${k[@]}" patch deployment store -p '{"spec":{"template":{"metadata":{"labels":{"gateway-ledger":"true"}}}}}'
"${k[@]}" expose deployment store --port=6379
"${k[@]}" create configmap provider --from-file=provider.mjs=examples/provider.js
"${k[@]}" create deployment provider --image=node:22-alpine -- node /service/provider.mjs
"${k[@]}" patch deployment provider -p '{"spec":{"template":{"metadata":{"labels":{"gateway-fixture":"true"}},"spec":{"volumes":[{"name":"src","configMap":{"name":"provider"}}],"containers":[{"name":"node","volumeMounts":[{"mountPath":"/service","name":"src"}]}]}}}}'
"${k[@]}" expose deployment provider --port=9080
hash=$(printf demo-only | sha256sum | cut -d' ' -f1)
"${k[@]}" create secret generic gateway-runtime \
  --from-literal=LEDGER_URL=redis://store:6379 \
  --from-literal=TENANTS="[{\"id\":\"demo\",\"keyHash\":\"$hash\",\"rpm\":120,\"parallel\":2,\"daily\":1000000}]" \
  --from-literal=UPSTREAMS='[{"id":"primary","url":"http://provider:9080/primary","model":"mock","input":1,"output":2},{"id":"backup","url":"http://provider:9080/backup","model":"mock","input":1,"output":2}]'
helm --kube-context "$context" upgrade --install gateway ./chart -n "$namespace" --set allowHttp=true --wait --timeout 2m
"${k[@]}" rollout status deployment/provider --timeout=90s
"${k[@]}" get pods
