# Subscription lifecycle

The new `subscription_configurations` table is separate from the experimental
`subscriptions` table. Legacy rows are not evidence of confirmation and are not
automatically migrated. The incompatible legacy dispatch consumer cannot be
enabled.

Creation validates eligibility and applies shared persistent IP and normalized
email limits. Confirmation and cancellation use separately limited explicit
POSTs. Tokens are generated independently, only their SHA-256 hashes are
stored, and confirmation expires after 24 hours. The reservation and pending
replacement commit together before sending. Reserved and uncertain confirmation
attempts block further sends to that email until an operator investigates.
Delivery failures are not automatically retried. The API never returns a token.

Confirmation delivery is **disabled by default**. The injectable transport is
used by tests; no real email is sent by the tests. The optional
`SUBSCRIPTION_CONFIRMATION_ENABLED=true` configuration constructs the IONOS
adapter and requires `WEB_ORIGIN` and the SMTP secrets. Do not enable it until
SMTP connectivity and actual delivery from Railway are verified and the
remaining production safeguards below are completed. `WEB_ORIGIN` must be HTTPS
except for localhost development. Configure `TRUSTED_PROXIES` explicitly as
comma-separated proxy addresses or ranges when terminating HTTPS at a proxy;
otherwise forwarded headers are not trusted. Never log request bodies, email
addresses, tokens, or token-bearing links at the proxy, API, or analytics layer.
Only explicitly trusted IP addresses and CIDRs are accepted; never trust a public
proxy range unless its operators overwrite client-supplied forwarding headers.
All subscription routes require HTTPS (except local development) and return
`Cache-Control: no-store`, including malformed requests.

The fixed one-hour windows default to 10 creation requests per IP, 3 per
normalized email, and 20 per IP independently for confirmation and
cancellation. Positive integer overrides are `SUBSCRIPTION_RATE_LIMIT_CREATION_IP`,
`SUBSCRIPTION_RATE_LIMIT_CREATION_EMAIL`, and `SUBSCRIPTION_RATE_LIMIT_ENDPOINT_IP`.
PostgreSQL stores atomic shared counters and UTC daily aggregate throttling
counts in `subscription_rate_limit_totals`, without addresses or request data.
Unavailable rate-limit storage causes a 503 rather than bypassing limits.

Cancellation takes the normalized-address advisory lock and refuses to
acknowledge cancellation while a reservation for that address is in flight.
The grouped price scheduler uses the same barrier through SMTP completion,
checks active status under the lock, and shares `subscription_mail_attempts`
so unresolved confirmation or price attempts block further sends. Each price
email receives a fresh individual cancellation token; its hash, event claims,
period claims and mail reservation are committed together.

Resolved attempt details are pruned after 90 days; unresolved attempts are
retained, as are legacy alert details for which a durable reservation cannot
be verified. Event reservations and period high-water marks are not pruned.
An operator must investigate a reserved or uncertain attempt before resolving
it, establish that no send remains in flight, and record a definite outcome
and resolution time only when supported by evidence. Do not retry the same
message; otherwise retain the unresolved record. See the read-only
[operator investigation procedure](OPERATOR-ATTEMPTS.md). Operator resolution tooling and
production recovery/concurrency verification remain pending. The legacy
standalone threshold formatter has no cancellation link and must not be enabled.
Do not enable real alerts until recovery and concurrency have been verified and
SMTP delivery has been verified from Railway.

## PostgreSQL integration checks and SMTP prerequisites

Set `TEST_DATABASE_URL` to a disposable or local PostgreSQL database whose user
can create and drop schemas, then run `pnpm --filter @gases/api test`. The
integration tests create isolated, randomly named schemas and remove them after
the run. Without this variable PostgreSQL tests are skipped; a green run with
skips is not evidence that the database-backed flows work.

`lifecycle-e2e.integration.spec.ts` exercises HTTP creation and confirmation,
real PostgreSQL repositories and grouped scheduling, simulated mail,
threshold/summary grouping, rejection, uncertainty, and cancellation in one
flow. Other integration tests cover rate limits, competing senders, recovery,
retention and interrupted database connections. The test inserts live
snapshots and signals directly: it does not exercise the worker, a real SMTP
server, frontend pages, or deployed infrastructure.

Before any real SMTP delivery test, keep user alerts disabled and complete the
remaining integration and operational work: provide a controlled transport
binding for the grouped consumer, verify startup migrations and scheduling in
the deployed topology, validate cancellation races and recovery across actual
process restarts and instances, and provide operator tooling for inspecting and
resolving uncertain attempts without retrying them. Confirm that HTTPS, trusted
proxy configuration and logging protections meet the SDD. Only then arrange a
controlled Railway SMTP connectivity and delivery test using the confirmed IONOS
settings and credentials stored as secrets; do not enable user alerts until
that test succeeds. No real mail or credentials are required for these tests.
