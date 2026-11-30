# Subscriptions and email alerts — Software Design Description

## Purpose and status

Define the agreed product behavior for creating, confirming, receiving, and cancelling gas oil C price subscriptions. This is the target design for frontend and backend developers, not a claim that the functionality is implemented. It supersedes earlier subscription rules, including the seven-day per-address email cooldown.

The current API has an experimental, disabled-by-default subscription and dispatch implementation with a different model. It must be adapted and verified before this design is enabled for real users. Price calculation and source limitations remain as specified in [Technical Architecture](../../tech.md) and the [Frontend SDD](../frontend/sdd.md).

## Subscription configuration

- The user supplies an email address and selects at least one of the national and provincial references. A configuration can include both, but at most one province.
- Each selected reference has its own mode: a price threshold or a periodic update. Thus a user can, for example, choose a national threshold and a weekly provincial update.
- A threshold is a positive price in €/litre with at most four decimal places. A periodic update is either daily or weekly and has no threshold. Explain that alert comparisons use backend precision even though displayed reference prices have two decimals.
- There is at most one active configuration per email address. To change preferences in the initial experience, cancel the existing configuration and create and confirm a new one; editing is not specified.
- An unconfirmed configuration is pending, not active. The recipient must confirm the email through a link before any price notifications are sent. The confirmation message is not a price notification.
- Each confirmation and price email includes an individual cancellation link. The link opens a confirmation step; confirming cancellation deactivates the entire associated configuration. Retain the inactive record without an automatic time limit. No account or password is required.
- A threshold is first evaluated on a qualifying update after confirmation, not immediately against the price already stored at confirmation.

### Confirmation, duplicates, and cancellation

- Confirmation links expire 24 hours after issue and are single-use. Opening a link displays a confirmation page; activation requires an explicit action, so automated email link scanners cannot activate a subscription. Expired or used links must not activate it; the user can submit a new request.
- Normalize email consistently for uniqueness, lookup, and dispatch. An active configuration cannot be overwritten by an unconfirmed request. New requests for an address with an active configuration do not alter it; the owner must cancel and create a new configuration to change preferences.
- If a new request arrives for an address with a pending configuration and no active configuration, replace its pending preferences and invalidate its previous confirmation link, then send a new confirmation message. At activation, enforce active-email uniqueness atomically. A province eligible when requested may age out while confirmation is pending; retain the preference if confirmed, but apply the normal pause and stale-data rules.
- Return the same generic submission response whether an address is new, already active, or pending, without disclosing its subscription status. Do not claim that a confirmation email was sent in every case. Apply abuse protection to submission and confirmation requests; precise limits remain an operational decision.
- Generate high-entropy, unguessable tokens, store only token hashes, and do not expose tokens in server access logs. Cancellation links remain usable while the configuration is active or pending and are invalidated after cancellation. Opening a link never cancels on its own: require an explicit confirmation action. A repeated or invalid cancellation request must not disclose whether a subscription exists.

## Provincial availability and coverage

Offer provincial subscriptions only for provinces whose latest valid provincial reference has a source date less than 30 days old. The boundary is exclusive: exactly 30 days old is not eligible. Calculate age from the source timestamp, not from retrieval or historical import time; future dates are not recent. Interpret source timestamps only in the independently verified source time zone, not a guessed zone. Eligibility must fail closed if the source instant cannot be interpreted unambiguously. Identify provinces using their Geoportal ID as text, not a name or postal code. The API must enforce the same rule as the form.

Explain that only provinces with recent data can be selected, and that coverage is limited and uneven. A recent reference does not establish that the available station sample is reliable or representative. Prices come from land-based stations and are not home-delivery quotes. Show the date and observation count where available. Do not invent values for provinces without data.

If an active configuration's province later ceases to qualify, preserve its preference. Pause provincial threshold triggers until a recent valid update makes it eligible again. Periodic updates continue to show the last available reference, clearly dated and marked as outdated when appropriate, or state that it is unavailable. Do not replace its date with the current time. A province can be unavailable for new subscriptions while its historical reference remains visible on the map.

## Threshold notifications

For each threshold scope, evaluate a newly updated reference against that scope's own target. A newly updated national or eligible provincial average at or below its target qualifies, even if the previous value was also at or below it; a threshold crossing is not required. A retained provincial reference does not trigger by itself. A new national reference can trigger independently of provincial updates.

Evaluate calculations using backend values, not two-decimal display prices. Historical backfill, failed queries, and invalid, future-dated, or more-than-48-hour-old source data must not trigger threshold notifications. The source timestamp's time zone must be independently verified before enabling dispatch.

Do not apply the former global seven-day cooldown: send qualifying threshold alerts on each eligible new update. Group threshold alerts and periodic updates that coincide at send time into one email for the address. An uncertain SMTP acceptance must not be automatically retried.

## Periodic updates

- Schedule a daily summary run at **00:00 UTC**, 36 minutes after the worker's scheduled ingestion at 23:24 UTC. The backend scheduler runs independently of ingestion success and without an open browser. This is a fixed UTC time, not a fixed local time in Spain.
- A daily update first becomes due at the next summary run after confirmation and then at each daily run. A weekly update first becomes due at the first summary run at least seven days after confirmation. Thereafter it becomes due at the first summary run at or after each successive seven-day interval anchored to that first due time.
- A periodic update is not conditional on the price meeting a threshold or on a price changing. Show the most recent available reference for the selected scope with its own source date; clearly indicate stale data. If there has never been a reference, explicitly say it is unavailable without assigning a price or date.
- Periodic updates do not transform an old reference into new data and do not turn a backfill into a threshold trigger.
- Send due updates even if ingestion fails, is missed, or has not completed by the summary run, using the latest available reference. The summary run does not wait indefinitely for ingestion; a later successful ingestion may independently trigger a threshold alert.
- Persist due periods and coordinate concurrent schedulers. If the backend is unavailable at a scheduled run, on recovery send at most one catch-up update per selected scope, using the latest reference; skip additional missed periods rather than replaying a backlog. Keep the original cadence anchor rather than shifting the schedule after a delay. Group scopes due together where possible. Never automatically retry an attempt whose SMTP acceptance is uncertain, including during catch-up; record and investigate it before further sends to that address.
- The worker remains responsible for ingestion only. The backend owns the independent summary scheduler and sending. For definite SMTP rejection, record the outcome; retry timing remains an operational decision.

## Email content

Identify the selected scopes and the reason for each included alert or update. Include available national and, when a province has been selected, provincial references with their own dates and coverage information; explicitly identify unavailable provincial data. An old provincial reference may provide context but must not appear newly updated. Explain the limitations of land-station prices and remind the recipient to contact their distributor. Do not imply a guaranteed delivery price. A national-only configuration does not require a province.

## Frontend and API responsibilities

The header action and Home callout lead to a dedicated subscription page. The form collects the email, scopes, the eligible province when needed, and each scope's mode and corresponding target or cadence. It explains coverage limitations and the confirmation requirement. Handle validation, loading, error, and success states; communicate that confirmation is required. User-facing copy follows the existing localization requirements.

The backend owns eligibility validation, active-email uniqueness, confirmation and cancellation, reference evaluation, periodic scheduling, dispatch, and persistent notification state. It must enforce the rules even when a client bypasses the form. Coordinate cancellation and sending to avoid dispatching a configuration after cancellation is confirmed. Concrete API routes and response envelopes, operational abuse limits, and the authoritative source time zone remain pending. Until the source time zone is verified, do not guess it or enable subscription behavior that depends on source age.

Keep the existing safety requirements: durable ingestion signals, duplicate prevention and concurrency coordination, SMTP outcome recording, no automatic retry when acceptance is uncertain, verified backup and restore, and verified SMTP delivery before real subscriptions are enabled. See [Technical Architecture](../../tech.md).

## Acceptance scenarios

- A national-only subscription requires no province; a provincial-only subscription requires one eligible province.
- A valid reference less than 30 days old can make a province selectable; importing an old reference today cannot.
- Independent national and provincial modes can be selected in the same configuration.
- No price email is sent before confirmation; cancelling deactivates the whole configuration.
- Confirmation and cancellation require explicit actions; merely opening either link changes no subscription state.
- A threshold already met at confirmation does not send immediately; a subsequent eligible update can trigger it.
- A newly updated threshold reference at the target qualifies, and another valid update still below the target can qualify again without waiting seven days.
- A retained old provincial reference cannot trigger an alert; a national threshold can trigger without a new provincial reference.
- Daily and weekly updates include the latest available reference even if unchanged, with its actual date and an appropriate stale or unavailable indication.
- A failed or missing ingestion does not prevent a due summary; scheduler recovery sends no backlog of missed updates.
- A province that ages out is unavailable for new provincial subscriptions, but an existing preference is preserved and can resume when qualifying data returns.
- Qualifying notifications that coincide are grouped, and uncertain SMTP outcomes are not automatically retried.
