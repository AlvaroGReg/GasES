# Subscription lifecycle

Subscription preferences are stored in `subscription_configurations`.

Creation validates eligibility and applies shared persistent IP and normalized
email limits. Confirmation and cancellation use separately limited explicit
POSTs. Tokens are generated independently, only their SHA-256 hashes are
stored, and confirmation expires after 24 hours. The reservation and pending
replacement commit together before sending. Reserved and uncertain confirmation
attempts block further sends to that email until an operator investigates.
Delivery failures are not automatically retried. The API never returns a token.

Confirmation delivery is **disabled by default**. The injectable transport is
used by tests; no real email is sent by the tests. The optional
`SUBSCRIPTION_CONFIRMATION_ENABLED=true` configuration constructs the Resend
HTTPS adapter, requiring `RESEND_API_KEY` and `RESEND_FROM`. Confirmation,
alert delivery, and cancellation were verified in Railway development on
2026-12-31. `WEB_ORIGIN` must be HTTPS
except for localhost development. Never log request bodies, email
addresses, tokens, or token-bearing links at the proxy, API, or analytics layer.
All subscription routes require HTTPS (except local development) and return
`Cache-Control: no-store`, including malformed requests.

Website cancellation-link requests use the Resend adapter and require the same
`RESEND_API_KEY`, `RESEND_FROM`, and `WEB_ORIGIN` settings as confirmation mail.
The Railway development environment has these Resend settings configured and
tested. Without Resend credentials the API starts, but cancellation-link
requests are unavailable. A partial Resend configuration causes startup to fail.
Requests use the existing explicit cancellation page and add a new
hashed cancellation token without invalidating older links. They use the same
normalized-email advisory lock and unresolved-attempt barrier as other mail.
Opening the emailed link does not cancel; the user must explicitly confirm.
Unknown/inactive addresses and email-limited requests receive the same generic
202 response as eligible requests, and cancellation sends no follow-up message.

Price notifications are also **disabled by default**. Setting
`SUBSCRIPTION_PRICE_NOTIFICATIONS_ENABLED=true` binds the grouped scheduler to
the same Resend HTTPS adapter.

The fixed one-hour windows default to 10 creation requests per IP, 3 per
normalized email, and 20 per IP independently for confirmation and
cancellation. Positive integer overrides are `SUBSCRIPTION_RATE_LIMIT_CREATION_IP`,
`SUBSCRIPTION_RATE_LIMIT_CREATION_EMAIL`, and `SUBSCRIPTION_RATE_LIMIT_ENDPOINT_IP`.
Cancellation-link requests separately default to 10 per IP and 3 per normalized
email per hour; overrides are `SUBSCRIPTION_RATE_LIMIT_CANCELLATION_REQUEST_IP`
and `SUBSCRIPTION_RATE_LIMIT_CANCELLATION_REQUEST_EMAIL`.
PostgreSQL stores atomic shared counters and UTC daily aggregate throttling
counts in `subscription_rate_limit_totals`, without addresses or request data.
Unavailable rate-limit storage causes a 503 rather than bypassing limits.

Cancellation takes the normalized-address advisory lock and refuses to
acknowledge cancellation while a reservation for that address is in flight.
The grouped price scheduler uses the same barrier through send completion,
checks active status under the lock, and shares `subscription_mail_attempts`
so unresolved confirmation or price attempts block further sends. Each price
email receives a fresh individual cancellation token; its hash, event claims,
period claims and mail reservation are committed together.

Resolved attempt details are pruned after 90 days; unresolved attempts are
retained. Event reservations and period high-water marks are not pruned.
An operator must investigate a reserved or uncertain attempt before resolving
it, establish that no send remains in flight, and record a definite outcome
and resolution time only when supported by evidence. Do not retry the same
message; otherwise retain the unresolved record. See the read-only
[operator investigation procedure](OPERATOR-ATTEMPTS.md). Operator resolution tooling and
additional deployed recovery/concurrency verification remain pending.

## PostgreSQL integration checks and email prerequisites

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
snapshots and signals directly: it does not exercise the worker, a real email
server, frontend pages, or deployed infrastructure.

Startup and migration execution have been validated by the Railway deployment
and startup evidence recorded in [the deployment log](../../../../docs/deployments.md).
Further operational verification includes scheduling in the deployed topology,
cancellation races and recovery across actual process
restarts and instances, and operator tooling for resolving uncertain attempts
without retrying them. Check that HTTPS, trusted proxy configuration and logging
protections meet the SDD. No real mail or credentials are required for the
automated tests.
