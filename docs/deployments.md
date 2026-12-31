# Deployment validation log

After each publication, record the UTC date, environment, commit, affected
services and Railway deployment IDs, observed final statuses, health and
startup checks, and any failures or checks not yet performed. Check the
specific deployment, not just the most recent one. Never include secrets,
email addresses, tokens, request bodies, or other personal data.

## 2026-12-31 — Railway development

- Deployed commit: `32a230f974580b72b7afcaf7cb6f44a598419942`.
- API deployment `0cbcc379-c678-4b6c-b281-c7a18d9f3cc6`, created at
  08:28 UTC: Railway reported `SUCCESS` and its instance `RUNNING`.
  The runtime log reports that the Nest application started successfully.
  Subscription migrations run synchronously during module initialization
  before startup completes, so this validates successful startup and migration
  execution for this deployment. It does not prove that a new migration was
  applied on this particular start or cover every migration scenario.
- Web deployment `9abfdabd-312e-46e8-9f26-1415a7ef8288`, created at
  08:24 UTC: Railway reported `SUCCESS` and its instance `RUNNING`.
- Worker deployment `9549a8cb-e769-4bac-9521-b85474ba6b48`, created at
  08:24 UTC: Railway reported `SUCCESS` for a **build-only** deployment.
  Its scheduled execution was not checked.
- The API runtime log reported HTTP 503 responses from the Geoportal during
  historical backfill on startup. This is separate from startup and migration
  validation; the affected imports were not verified in this check.
- Railway deployment status and runtime logs were inspected; no new
  publication or independent HTTP health check was performed for this entry.
