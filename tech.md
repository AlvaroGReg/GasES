# Technical Architecture

This document describes the architecture of the gas oil C alert application. Functional decisions and agent instructions are in [AGENTS.md](AGENTS.md). Items marked as pending need further implementation, verification, or a decision.

## Goal and scope

Query gas oil C prices published by land-based stations on the Geoportal daily, calculate national and provincial reference prices, display them in a frontend, and send email alerts without requiring users to keep the website open.

The averages are indicators of the available stations, not delivery quotes and not necessarily representative of the market. They must be accompanied by their date, observation count, and an explanation of their coverage. Alerts invite users to contact their distributor.

The initial source is the [Ministry's official REST service](https://sedeaplicaciones.minetur.gob.es/ServiciosRESTCarburantes/PreciosCarburantes/help). Direct distributors and other sources are out of scope at this stage.

## Monorepo

A single repository with pnpm workspaces and independent TypeScript applications:

```text
apps/
  web/       React frontend
  api/       NestJS API
  worker/    Geoportal ingestion and persistence
packages/    Shared code, as needed
```

The web app uses React with Vite. Local development uses Docker Compose Watch for the API, web app, and worker, with PostgreSQL running in a persistent named volume. Run `pnpm dev` to start the stack.

PostgreSQL provides shared persistence. The TypeScript applications use the `pg` client, with shared ingestion schema code in `packages/database` and API-owned subscription schema migrations. Go may be considered later if a specific need arises; it is not part of the initial implementation.

### Responsibilities

| Component | Responsibility |
| --- | --- |
| Frontend | Display backend-calculated national and provincial references, historical series, and station observations; allow users to create and cancel alerts. |
| NestJS API and backend domain services | Read persisted source data, calculate and expose price references and history, manage subscriptions, evaluate alerts, and coordinate notifications. |
| Worker | Retrieve Geoportal responses, perform ingestion-level checks, and persist the complete response and station observations to PostgreSQL. It handles ingestion only; the backend owns derived calculations and alert behavior. |
| PostgreSQL | Store the data needed for prices, subscriptions, and notification state. |

Deployment uses Docker and Railway, initially with a development environment only. The worker is a separate Railway cron service. A PostgreSQL outbox row signals a live ingestion with valid provincial prices in the same transaction as the snapshot; historical imports do not enqueue events. The API/backend owns derived price data, alert evaluation, and dispatch. Confirmation and grouped price notifications use Resend's HTTPS API through a shared adapter. Delivery remains disabled by default; end-to-end recovery, concurrency, and delivery from Railway still require verification.

## Price retrieval

### Source

The initial query is [EstacionesTerrestres/FiltroProducto/7](https://sedeaplicaciones.minetur.gob.es/ServiciosRESTCarburantes/PreciosCarburantes/EstacionesTerrestres/FiltroProducto/7), where `7` identifies gas oil C. The service also provides historical queries by date (`dd-MM-yyyy`): `EstacionesTerrestresHist/FiltroProducto/{DATE}/7`.

The Geoportal indicates that its current response is updated every half hour. The application will query it once per day; this does not imply that every station's price has changed.

### Scheduling

Railway cron runs the worker once every 24 hours at **23:24 UTC**, using the expression `24 23 * * *`. A source update was observed at **23:28 Spanish peninsular winter time**, equivalent to **22:28 UTC**. The working assumption is that publication remains at 22:28 UTC year-round, which would be 00:28 peninsular summer time; this summer behavior has not been observed. The worker therefore runs 56 minutes after the assumed publication time, without changing its UTC schedule. An earlier changed response was retrieved at 23:24 UTC (snapshot 27, compared with snapshot 26); retrieval time alone does not establish the exact publication time. Each run must finish before the next scheduled execution.

Provincial eligibility compares calendar dates; the 48-hour dispatch limit uses our ingestion signal's creation time.

One query is shared by all users. The API and frontend read persisted data instead of querying the Geoportal for each request or user.

### Validation and calculation

1. The worker retrieves and persists each successful source response, recording the query time and, when available, the source date. It retains the complete source payload and related station observations.
2. A price is valid only when it parses as a numeric value greater than zero. Persist invalid or missing parsed prices as SQL `NULL`, while preserving the original value in the raw payload, so they cannot enter an average accidentally.
3. For each province, the backend selects the latest snapshot containing valid prices and averages the valid station prices in that snapshot only. It does not merge snapshots or use each station's last-known value. Provincial references remain available when old and include that snapshot's source date, retrieval time, and observation count.
4. The latest national average uses latest provincial references whose source dates are within the last calendar month. Each province contributes its snapshot average once, equally weighted regardless of station count. Provinces without a recent snapshot remain on the map using their latest provincial reference but do not contribute to the national average. A backfill/import time does not make old source data fresh.
5. Calculate from unrounded values, then round derived backend values to four decimal places. The frontend formats prices to two decimal places and never uses display-rounded values in calculations.
6. Expose each reference with its observation count, source snapshot, and source/retrieval dates. A dataset with no valid prices does not produce a new reference.

Station identity is ignored when calculating averages; stations are not specially weighted. If individual observations are stored historically, retain their identity and provenance so changes in the sample can be interpreted. Stations entering or leaving the sample can affect the average even when other stations' prices do not change.

The map's latest provincial reference uses the province's latest snapshot containing valid prices, regardless of age; the frontend fades older provincial data toward gray based on the snapshot's source date. The national average separately excludes provincial snapshots older than one calendar month. The selected-province detail shows the individual valid station prices from the same snapshot as the average. These are backend read/calculation semantics; the frontend displays the values and dates supplied by the API without recalculating them.

If a query fails, its response is unexpected, or it contains no valid data, do not replace the last valid value with an empty one or assign it a new date. Do not generate threshold alerts from failed queries or historical imports; periodic updates may report a dated, clearly stale reference. Validate live responses and reject ingestion signals more than 48 hours old or dated in the future, based on our signal creation time rather than the source timestamp.

## Subscriptions and alerts

The target product behavior is specified in the [Subscriptions SDD](specs/subscriptions/sdd.md). An email-confirmed configuration chooses national and/or one eligible province, with a threshold or daily/weekly update independently per selected scope. Only provinces with a valid source calendar date from today through 29 days ago, compared with today's UTC calendar date, are eligible for new provincial subscriptions; recency does not establish representativeness.

Newly updated references at or below their selected thresholds can trigger on every valid update after confirmation. Daily and weekly updates are not threshold-dependent. Group notifications that coincide; there is no global seven-day cooldown. A backend summary scheduler runs at 00:00 UTC independently of ingestion success, with cadence and catch-up semantics defined in the SDD. Periodic updates can report an old reference with its actual date and a stale indication, or indicate unavailability. Old ingestion signals and historical imports cannot trigger a threshold alert. Include available references and dates, explain coverage, and remind recipients to contact their distributor.

One configuration per email may be active after confirmation. Users can request a cancellation link from the website using their email, or use a link in an existing subscription email. Opening a link does not cancel: an explicit confirmation deactivates the entire configuration. Do not send a separate cancellation notification; retain the inactive record without an automatic time limit. The website request must protect address privacy, limit abuse, and follow the provider outcome and concurrency safeguards specified in the Subscriptions SDD. The subscription lifecycle and notification components are under development and must be integrated and verified before activation for real users.

Persist scheduling and notification state across process restarts. Avoid duplicate emails on retries or concurrent runs; record send outcomes and do not present failures as sent. Do not automatically retry the same message after rejection or uncertain provider acceptance; future eligible events and periods may generate new messages. Do not impose an application-level sending quota or batch size. Subscription endpoint abuse limits are specified separately in the Subscriptions SDD.

Delete resolved notification-attempt details 90 days after resolution while preserving minimal deduplication and scheduling state; retain unresolved attempts until reviewed. Inactive subscriptions remain retained without an automatic time limit.

### Email transport and IONOS access

- Use Resend's HTTPS API for confirmation and price emails. The API uses a single-request `fetch` adapter without automatic retries. IONOS SMTP is not used by the application; it cannot deliver from Railway Hobby, and Railway documents outbound SMTP as available only on Pro and above. Do not upgrade Railway for this project.
- Keep the existing IONOS mailbox and domain; configure a verified Resend sender so replies can continue to reach the mailbox. Review existing DNS records before making changes and never replace or remove MX records blindly. Verify the provider's domain authentication requirements without disabling existing mail or web services.
- Store the Resend API key as a Railway secret, never in source control or chat. Confirm account activation, domain verification, sender configuration, and actual delivery from Railway before enabling real subscriptions.
- Resend's free plan currently advertises 100 emails per day and 3,000 per month; verify current limits and pricing before activation. These are provider limits, not application quotas. Do not add an application-level quota or batch size; record definite provider rejections, including quota failures, and uncertain outcomes without retrying the same message automatically.
- Provider API acceptance is not final delivery. Classify timeouts, interrupted requests, and unclassified failures as uncertain unless definite non-acceptance is established. Prevent automatic retries, including any client-library retry, when acceptance is uncertain.
- The project-root `opencode.json` contains the project-scoped IONOS Hosting MCP endpoint for agent use. It reads `IONOS_HOSTING_MCP_TOKEN` from the environment. That token is for OpenCode's IONOS Hosting MCP access only: do not commit it, put it in Railway, or use it as a Resend API key. The MCP can manage supported IONOS domain/DNS resources, but it does not configure mailboxes.

## Frontend architecture

The frontend is a React application built with Vite. Its page, navigation, theme, and map requirements are described in the [Frontend SDD](specs/frontend/sdd.md). The provincial map uses **`d3-geo`** to project province GeoJSON and render it as SVG; the current implementation fetches the boundary asset at runtime and maps source province names in the Home page.

## Initial data model

The PostgreSQL model must represent at least:

| Information | Required data |
| --- | --- |
| Query | Outcome, query time, and source date when available. |
| Average | National or provincial scope, price, observation count, source query, and its own retrieval date. |
| Subscription | Email, confirmation and cancellation status, selected scopes, optional province, and independent threshold or periodic settings for each selected scope. |
| Notification | Email, send time and outcome, included alerts, and enough scheduling and dispatch state to prevent duplicates and honor selected cadences. |
| Station observation | Snapshot, station identity, province, source fields, parsed price, and query/source dates. |

### Geoportal snapshot and station-observation tables

Use a relational parent-child model:

- `geoportal_snapshots`: one row per successful source response, with `id`, `retrieved_at` (`timestamptz` for our actual query/import time), `source_date` (the Geoportal's `Fecha` string exactly as returned), `source_url`, and the complete unmodified `payload` (`jsonb`).
- `station_observations`: one row for each station in a snapshot, related by `snapshot_id` foreign key. Use `(snapshot_id, station_id)` as a unique key when station IDs are present and unique in the response. Capture station attributes on each observation so historical changes to a station's province or address are not overwritten by newer data.

Use English `snake_case` for database and internal field names. Map the source station keys explicitly:

| Source field | Internal field | Type |
| --- | --- | --- |
| `C.P.` | `postal_code` | `text` |
| `Dirección` | `address` | `text` |
| `Horario` | `opening_hours` | `text` |
| `IDCCAA` | `autonomous_community_id` | `text` |
| `IDEESS` | `station_id` | `text` |
| `IDMunicipio` | `municipality_id` | `text` |
| `IDProvincia` | `province_id` | `text` |
| `Latitud` | `latitude` | `numeric` |
| `Localidad` | `locality` | `text` |
| `Longitud (WGS84)` | `longitude` | `numeric` |
| `Margen` | `margin` | `text` |
| `Municipio` | `municipality` | `text` |
| `PrecioProducto` | `price` | `numeric` |
| `Provincia` | `province` | `text` |
| `Remisión` | `submission` | `text` |
| `Rótulo` | `brand` | `text` |
| `Tipo Venta` | `sale_type` | `text` |

Keep identifiers as text, including leading zeroes. Parse decimal commas for relational numeric fields; the raw `payload` retains the exact source strings and keys. Store `source_date` without assigning an assumed timezone; `retrieved_at` is an independent UTC-aware timestamp.

### Initial historical backfill

On API startup, check which historical source dates are already stored for the current year and query missing dates from January 1 through yesterday using `EstacionesTerrestresHist/FiltroProducto/{DATE}/7`. The backfill runs asynchronously so the API can start serving requests while it runs. A PostgreSQL advisory lock prevents concurrent API instances from performing the same backfill simultaneously. As of **2026-11-17**, the endpoint accepted dates through **2026-11-16** (320 calendar dates inclusive from January 1); the current day is not available from this historical endpoint yet. Do not create fabricated station observations for dates with an empty or invalid response. Save successful responses in the same snapshot and observation tables, including the raw payload, source `Fecha`, and actual backfill `retrieved_at`. Missing or failed dates are eligible for retry the next time the API starts.

Historical responses have `Fecha` at `00:00:00`; that value is sufficient to distinguish them from ordinary current-price responses, so no separate historical-origin flag is required solely for that distinction. Backfilled historical records are not new live updates and must not trigger alerts. Keep any already captured live snapshots as separate observations; the historical endpoint does not recreate intraday calls.

Store amounts with suitable decimal precision. Round calculated backend values to four decimal places and display prices to two decimal places in the frontend. Compare thresholds using calculated values, not strings formatted for display.

## API and testing

The API must allow clients to retrieve backend-calculated national and provincial references, daily chronological history for 1-year, 6-month, 3-month, and 1-month ranges, recent station observations, and their provenance dates, as well as create, confirm, and cancel subscriptions. The API owns all average and history calculations; the frontend only formats values and renders map comparisons and chart points. Logical data requirements and calculation semantics are described in the [Frontend SDD](specs/frontend/sdd.md); subscription behavior, target routes, response envelopes, and token lifecycle are in the [Subscriptions SDD](specs/subscriptions/sdd.md).

Keep the Geoportal adapter separate from calculations and alert logic. In particular, test average calculations with partial or invalid data, retention of provincial dates, provincial eligibility, independent modes, threshold evaluation, periodic scheduling, confirmation, cancellation, grouping, and source or sending failures. Verify that cron is configured for 23:24 UTC (`24 23 * * *`).

## Deployment

- Railway will initially host only the development environment, with separate web, API, worker, and PostgreSQL services. See the README for their deployment configuration.
- A future backup system is planned: a Railway cron will run daily PostgreSQL `pg_dump` exports to encrypted external storage. The storage provider, retention, monitoring, schedule, and restore verification remain to be decided. Implement it after the functionality is in place; it is not a prerequisite for development or subscriptions. A daily dump cannot recover changes made after the latest successful backup.
- Railway cron starts the worker; the worker does not need a public domain to perform its job. After eligible ingestion the worker explicitly signals the backend to dispatch alerts; evaluation and sending remain backend responsibilities and do not depend on an open browser session.

## Pending decisions

- Resend: store `RESEND_API_KEY` as a Railway secret and configure `RESEND_FROM`; verify the sender domain and test actual delivery from the deployed environment before enabling user subscriptions.
- Integrate threshold alerts and periodic summaries so coincident notifications share a reservation and email, including individual cancellation links. Verify recovery and concurrency coordination across senders, including cancellation races and duplicate prevention.
- Configure and authenticate the project-scoped IONOS Hosting MCP by providing `IONOS_HOSTING_MCP_TOKEN` through the local agent environment. The project config is present; the token is not. Use the MCP to inspect DNS before any changes.
- Decide the external backup provider, retention, monitoring, schedule, and restore verification before implementing the planned backup system.
- Verify the complete subscription lifecycle, shared abuse protection, and no-same-message-retry policy described in the Subscriptions SDD, including process failures and multiple instances. Provide operator procedures or tooling for unresolved attempts before enabling real notifications.
