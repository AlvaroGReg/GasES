-- Apply as a migration, not automatically at API startup. Enqueue in the
-- SAME transaction as live snapshot ingestion, after validation.
CREATE TABLE alert_dispatch_events (
  snapshot_id bigint PRIMARY KEY REFERENCES geoportal_snapshots(id),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'complete', 'expired')),
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);

-- Retain permanently, independently of the attempt retention policy.
CREATE TABLE alert_dispatch_reservations (
  snapshot_id bigint NOT NULL REFERENCES alert_dispatch_events(snapshot_id),
  configuration_id bigint NOT NULL,
  PRIMARY KEY (snapshot_id, configuration_id)
);
