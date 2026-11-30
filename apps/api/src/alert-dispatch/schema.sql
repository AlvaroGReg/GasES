-- Apply as a migration, not automatically at API startup. Enqueue in the
-- SAME transaction as live snapshot ingestion, after validation.
CREATE TABLE alert_dispatch_events (
  snapshot_id bigint PRIMARY KEY REFERENCES geoportal_snapshots(id),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'complete', 'expired')),
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);

CREATE TABLE alert_dispatch_attempts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  snapshot_id bigint NOT NULL REFERENCES alert_dispatch_events(snapshot_id),
  email text NOT NULL,
  message jsonb NOT NULL,
  status text NOT NULL CHECK (status IN ('reserved', 'accepted', 'rejected', 'uncertain')),
  created_at timestamptz NOT NULL,
  finished_at timestamptz,
  UNIQUE (snapshot_id, email)
);
-- Retain permanently, independently of the attempt retention policy.
CREATE TABLE alert_dispatch_reservations (
  snapshot_id bigint NOT NULL REFERENCES alert_dispatch_events(snapshot_id),
  configuration_id bigint NOT NULL,
  PRIMARY KEY (snapshot_id, configuration_id)
);
CREATE INDEX alert_dispatch_attempts_email_idx ON alert_dispatch_attempts (email, status, finished_at);
-- Last line of defence if the session lock disappears while SMTP is in flight.
-- Existing duplicate unresolved attempts must be reviewed before applying.
CREATE UNIQUE INDEX alert_dispatch_attempts_unresolved_email_idx
  ON alert_dispatch_attempts (email) WHERE status IN ('reserved', 'uncertain');
