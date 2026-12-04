# Alert dispatch integration

Dispatch remains disabled and cannot be enabled through configuration. The
threshold evaluator uses confirmed configurations and event-specific references;
the worker writes a durable signal in the same transaction as valid live data.
Backfills do not create signals. Signal age is measured from its creation time,
not the source timestamp; future signals and those over 48 hours old expire.

The dispatcher serializes processing with a global advisory lock. Cancellation
and senders coordinate with a per-address advisory lock. It reserves each event and configuration durably before sending,
holds the normalized-email lock shared with confirmation, and blocks addresses
with unresolved confirmation or price attempts. Accepted and rejected events
are not retried, and uncertain attempts require operator review. The reservation
ledger must survive deletion of resolved attempt details.

References are reconstructed for the event, not later snapshots. A retained
province is context, not a trigger. Provincial thresholds also require a source
calendar date from today through 29 days ago. The national threshold may trigger
when a different province supplies an updated national input.

The grouped scheduler runs on startup and checks every minute for pending
signals and periods due at 00:00 UTC, independently of ingestion. A single
dispatcher lock coordinates both paths. Under the shared email lock, one
transaction reserves event identities, due scope high-water marks, a price
attempt and a fresh cancellation token hash. The lock remains held through the
send and outcome recording. Coincident reasons are included in one message;
missed periodic backlog is skipped. The Nest consumer requires an explicitly
injected `GROUPED_PRICE_TRANSPORT`; no production transport is bound. Tests
inject a simulated transport only. No SMTP configuration enables this consumer.

## Verification

On 2026-12-04 the API suite ran against PostgreSQL 17.5 using a disposable
database copied from local development: **70 passed, none skipped**. This
included grouped event and period reservations, concurrent reservations,
rejected and uncertain outcomes, cancellation coordination, token lifecycle,
retention, periodic recovery, and event-specific price references. No real mail
was sent. Two integration tests were corrected to check cancellation while
the email reservation is held and to measure token expiry against PostgreSQL's
clock rather than assuming the container and host clocks are identical.

For repeatable runs, set `TEST_DATABASE_URL` to a dedicated disposable database,
not the development database; see the [test instructions](../../../README.md#development).
The suite skips database integration tests when that variable is absent.

Before enabling actual notifications:

- Review legacy resolved attempts without verifiable deduplication ledger entries:
  the cleanup conservatively retains these rather than risk replaying them.
- Security-review cancellation and connection-loss races across all senders;
  add full process-kill/recovery and deployed multi-instance tests.
- The old standalone dispatch and periodic classes are retained for
  compatibility tests and must not be enabled as alternative production senders.
- Verify SMTP connectivity and actual delivery from Railway. Do not enable real
  subscriptions or dispatch until these tasks are complete.
