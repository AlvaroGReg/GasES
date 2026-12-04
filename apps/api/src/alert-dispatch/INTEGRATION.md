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

The periodic scheduler runs on startup and checks every minute for periods due
at 00:00 UTC. It uses an independent scheduler lock, the shared email lock,
`subscription_mail_attempts`, and a durable per-configuration/scope high-water
mark. It groups due periodic scopes, skips missed backlog, and issues a fresh
cancellation link. The Nest consumer requires an explicitly injected
`PERIODIC_SUMMARY_TRANSPORT`; no production transport is bound. Tests inject a
simulated transport only. No SMTP configuration enables the scheduler.

Before enabling actual notifications:

- Integrate threshold and summary dispatch into a single reservation and email
  when they coincide. The disabled legacy threshold consumer currently cannot
  group with periodic summaries and still lacks cancellation links.
- Review legacy resolved attempts without verifiable deduplication ledger entries:
  the cleanup conservatively retains these rather than risk replaying them.
- Security-review cancellation and connection-loss races across all senders;
  add full process-kill/recovery and deployed multi-instance tests.
- Verify SMTP connectivity and actual delivery from Railway. Do not enable real
  subscriptions or dispatch until these tasks are complete.
