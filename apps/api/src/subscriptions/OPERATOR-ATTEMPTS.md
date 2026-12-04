# Investigating blocked notification attempts

This procedure is for authorized operators. It is read-only: it does not send,
retry, or resolve messages. Real notifications must remain disabled until SMTP
delivery from Railway and end-to-end recovery and concurrency have been verified.
See the [subscription lifecycle](README.md) and
[Subscriptions SDD](../../../../specs/subscriptions/sdd.md).

## What needs investigation

An attempt in `reserved` or `uncertain` blocks further sends to its address.
`reserved` means a reservation was committed; it does **not** establish whether
SMTP was called or accepted the message. `uncertain` likewise means acceptance
is unknown. Neither age, a process restart, a missing advisory lock, nor absence
of a delivery report proves non-acceptance. SMTP acceptance is not final delivery.

The current implementation uses `subscription_mail_attempts` for confirmation
and grouped price mail; `alert_dispatch_attempts` contains legacy threshold
attempts. Both tables can block a recipient. The legacy standalone consumer is
not approved for real alerts. Attempt details can contain personal data; legacy
`message` may also contain content. Never log addresses, message bodies, tokens,
or token-bearing links, and restrict case records and database access accordingly.

## Read-only inventory

Connect to the intended environment using an authorized, read-only PostgreSQL
role. Verify the environment and schema before running these queries; migrations
may not yet be installed everywhere. Use a protected terminal and do not save
query output to shared logs. The following inventory deliberately omits addresses
and message content. IDs are meaningful only with their table name.

```sql
BEGIN READ ONLY;
SET LOCAL TIME ZONE 'UTC';

SELECT 'subscription_mail_attempts' AS attempt_table, id::text AS attempt_id,
       kind, outcome AS state, created_at
FROM subscription_mail_attempts
WHERE outcome IN ('reserved', 'uncertain')
UNION ALL
SELECT 'alert_dispatch_attempts', id::text, 'legacy_threshold', status, created_at
FROM alert_dispatch_attempts
WHERE status IN ('reserved', 'uncertain')
ORDER BY created_at, attempt_table, attempt_id;

COMMIT;
```

For a selected **subscription** attempt, replace the example UUID with the
inventory ID. These detail rows identify claimed events and periods without
exposing the recipient. Confirmation attempts normally have neither.

```sql
BEGIN READ ONLY;
SELECT attempt_id, snapshot_id, configuration_id
FROM subscription_threshold_attempt_details
WHERE attempt_id = '00000000-0000-0000-0000-000000000000'::uuid;
SELECT attempt_id, configuration_id, scope, period
FROM subscription_periodic_attempt_details
WHERE attempt_id = '00000000-0000-0000-0000-000000000000'::uuid;
COMMIT;
```

For a legacy attempt, inspect `snapshot_id`, `status`, `created_at` and
`finished_at` by its inventory ID; do not select `email` or `message` in routine
inventory. If recipient identification is genuinely necessary for provider
investigation, use a separately authorized private channel and minimize access.
The inventory is a point-in-time view; re-read state before any escalation.

## Evidence and escalation

1. Record the environment, table, attempt ID, state, creation time, investigation
   time, and relevant event/period IDs in a restricted incident record. Assign an
   owner. Do not copy recipient or message data into normal logs or tickets.
2. Coordinate with the service owner to establish whether the originating sender
   and SMTP operation have definitely finished, including across instances and
   connection failures. The email advisory lock normally spans SMTP, but a lost
   database session can release it while SMTP remains in flight. A free lock,
   stopping one instance, or elapsed time alone is insufficient proof.
3. Seek trustworthy, correlated SMTP provider evidence for the specific attempt.
   Record its provenance and times privately. A definite SMTP acceptance supports
   `accepted`; definitive non-acceptance supports `rejected`. An exception,
   timeout, missing log, or lack of final delivery is not by itself proof of
   rejection. Current application logs intentionally omit recipient and content;
   they may not permit correlation. If evidence is insufficient, keep the attempt
   unresolved and the recipient blocked.
4. Escalate a supported definite outcome and proof that no send is in flight to
   the service owner. There is currently **no verified operator resolution
   mechanism**: do not manually update or delete attempt rows or bypass the block.
   A future controlled resolution must coordinate with all senders, preserve
   event reservations and period high-water marks, record the evidence and
   resolution time, and be verified against concurrent sends and cancellation.
   Do not infer rejection merely to unblock an address.

Never resend the same confirmation, threshold, or summary message, even after
definite rejection. Future eligible events or periods are distinct messages;
normal catch-up and cadence rules still apply after a legitimate resolution.
Unresolved attempts are not automatically pruned. Resolved details are eligible
for pruning 90 days after resolution; legacy details without a verifiable durable
reservation are retained. Preserve deduplication and scheduling ledgers. Inactive
subscription retention is unaffected.
