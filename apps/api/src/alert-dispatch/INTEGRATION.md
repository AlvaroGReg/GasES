# Alert dispatch integration contract

This document describes the **current experimental implementation**, not the
agreed target product behavior. Its seven-day cooldown and subscription model
are superseded by the [Subscriptions SDD](../../../../specs/subscriptions/sdd.md).
The consumer, storage, and API must be adapted to that design before enabling
real subscriptions. References below to the cooldown document existing code,
not a requirement to retain it.

The API wires the consumer and initializes its schema, but dispatch and new
subscriptions are disabled by default. `schema.sql` describes the tables; do
not apply it blindly to an initialized database. All dispatch instances must
use the same PostgreSQL database and advisory lock.

## Durable worker signal

In the existing transaction that persists a validated *live* snapshot and all
its observations, execute:

```sql
INSERT INTO alert_dispatch_events (snapshot_id) VALUES ($1)
ON CONFLICT (snapshot_id) DO NOTHING;
```

Only signal successful responses with valid observations. Never signal a
historical backfill, even a recent one. Commit the signal atomically with the
snapshot; do not use an HTTP request as the only signal. The API must drain
pending events at startup and periodically, independent of browser sessions.
Event rows are idempotent by snapshot ID. The worker must not send mail.

## Adapters and activation

Construct `AlertDispatcher` with `PostgresDispatchStore`, `DispatchData` and
`MailTransport`. Its default configuration disables dispatch. Explicitly set
`enabled: true` and `verifiedSourceTimeZone` only after the Geoportal source
timezone has been independently verified and SMTP delivery and backups have
been tested. No source timezone is currently established. Invalid IANA zone
configuration fails closed. `validatedSourceInstant` must parse the original
source timestamp in that verified zone, reject ambiguous/nonexistent local
times, historical imports, unsuccessful responses and snapshots without valid
prices. The core rejects future and over-48-hour-old source instants at
processing time. A delayed event may therefore expire rather than send.

`references(event)` must calculate the references as of this exact snapshot
and indicate updated national/provincial references only when the event actually
changes their selected input snapshots. Do not simply use `latest()`: later
snapshots can exist when a pending signal is processed. A retained province
can be included in a message but cannot trigger on its own. Values must use
backend four-decimal calculations, not frontend display rounding.

In the current implementation, `eligibleSubscriptions` selects active subscriptions, uses one consistently
normalized email identity, and exclude addresses with accepted notifications
less than seven days ago or unresolved `reserved`/`uncertain` attempts *before*
evaluating conditions. It groups all subscriptions for an address.
Cancellation and subscription edits must be coordinated with dispatch so the
adapter sees current active subscriptions at send time. The store repeats the
legacy cooldown and unresolved checks when reserving, under the global dispatcher
lock; other writers must honor that lock too.

The transport returns `accepted` only upon definite SMTP acceptance, `rejected`
only upon definite non-acceptance, and `uncertain` otherwise. Exceptions are
uncertain. A committed `reserved` attempt is deliberately never retried:
process death may have happened after SMTP accepted it. Both `reserved` and
`uncertain` block the address until a human investigates and resolves the
record. Rejected attempts are not retried for the same event; future events
may try again. Persisted messages include subscription and price details.
After restoring a database backup, keep dispatch disabled until notification
history is reviewed; the restored state may omit actual deliveries.

The real SMTP connection and delivery have not been tested. Recovery, locking,
and cancellation must be verified under real concurrency before activation.
