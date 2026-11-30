# Alert dispatch integration

Dispatch remains disabled and cannot be enabled through configuration. The
threshold evaluator uses confirmed configurations and event-specific references;
the worker writes a durable signal in the same transaction as valid live data.
Backfills do not create signals. Signal age is measured from its creation time,
not the source timestamp; future signals and those over 48 hours old expire.

The dispatcher serializes processing with the global advisory lock shared with
cancellation. It reserves each event and configuration durably before sending,
holds the normalized-email lock shared with confirmation, and blocks addresses
with unresolved confirmation or price attempts. Accepted and rejected events
are not retried, and uncertain attempts require operator review. The reservation
ledger must survive deletion of resolved attempt details.

References are reconstructed for the event, not later snapshots. A retained
province is context, not a trigger. Provincial thresholds also require a source
calendar date from today through 29 days ago. The national threshold may trigger
when a different province supplies an updated national input.

Before enabling actual notifications, integrate cancellation links into price
messages, implement the independent 00:00 UTC periodic scheduler and grouping,
and coordinate its period identities and reservations with these locks and
attempts. Implement 90-day cleanup of resolved attempt details while retaining
deduplication state and unresolved attempts. Verify recovery and delivery
end-to-end, including SMTP connectivity from Railway. Do not enable real
subscriptions or dispatch until these tasks are complete.
