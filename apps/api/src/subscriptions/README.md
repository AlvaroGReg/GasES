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

Cancellation takes the experimental dispatcher's global advisory lock and
refuses to acknowledge cancellation while a legacy send reservation is in
flight. The replacement price dispatcher and scheduler must use a compatible
barrier through SMTP completion, check active status immediately before sending,
and share `subscription_mail_attempts` and its per-email lock so unresolved
confirmation or price attempts block further sends. They must issue a fresh
individual cancellation token for each price email and add its hash to
`subscription_cancellation_tokens`, preserving other valid links until the
configuration is cancelled. Coordinate issuance, cancellation, and
reservation atomically.

Future work also includes the SDD periodic scheduler, durable price-event and
period deduplication, operator resolution and 90-day cleanup of resolved attempt
details, configurable operational limits, and production recovery/concurrency
verification. Existing price notification formatting does not yet contain a
cancellation link and must not be enabled. Do not enable real alerts until all
of these pieces are implemented and SMTP delivery has been verified.
