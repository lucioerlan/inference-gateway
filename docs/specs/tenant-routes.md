# Bind admission to the tenant's permitted destinations

## Incident to avoid

A tenant can send prompts only to a regional endpoint. A second endpoint is healthy and expensive. Today the second price inflates every reservation and an overload can move the tenant's data to that endpoint.

## Contract

A tenant may supply an ordered `routes` array of upstream IDs. A missing array retains the configured order for existing installations. A new strict mode requires it everywhere. A malformed policy prevents the process from becoming ready. The control plane owns the entire list. Request fields and headers cannot extend it.

Resolve every ID once at startup. One plan, selected after authentication, must drive both the worst-case reservation and the entire retry chain. Keep provider credentials out of the object passed to the ledger. Do not disclose tenant IDs, destination URLs or prices through new metrics.

## Acceptance cases

1. Missing, empty, duplicate, non-string, unknown and null route cases have explicit behavior. An invalid strict-mode setting fails startup.
2. An approved cheap provider can serve a request whose reservation would be too large at the forbidden provider's price.
3. A tenant with a single route receives 503 on overload. The excluded provider receives zero calls and the ticket settles to zero.
4. A different tenant may put the secondary first. A retry after a 429 stays inside that tenant's order. Provider-reported usage uses the actual provider's prices.
5. Operators can enforce explicit routing through Helm without putting tenant data in the chart. Rolling upgrades document the old-pod hazard.

This policy controls application dispatch only. A compromised pod still requires external egress controls.
