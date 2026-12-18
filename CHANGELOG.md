# 2.1.0 · Tenant-bound routes

- Each credential now selects an ordered set of approved providers. Admission reserves against the same set.
- Existing accounts inherit the upstream order. Set `requireTenantRoutes=true` after provisioning explicit lists in the runtime Secret.
- The HTTP schema and Valkey keys remain compatible. Older binaries ignore route restrictions. Follow the [two-stage upgrade](docs/operations.md#restrict-destinations-without-changing-tenant-keys) before introducing restricted traffic.
- Before rollout, run the [HTTP cases](test/tenant-routes.test.js), integration suite and a regional failover drill.
