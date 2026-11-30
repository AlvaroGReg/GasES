import { Pool } from 'pg';

// This migration deliberately neither reads nor changes the experimental tables.
export async function migrateSubscriptions(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('gases.subscription_configurations.migrations', 0))");
    await client.query(`CREATE TABLE IF NOT EXISTS subscription_schema_versions (
      version INTEGER PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
    const version = await client.query('SELECT 1 FROM subscription_schema_versions WHERE version = 1');
    if (version.rowCount === 0) {
      await client.query(`
        CREATE TABLE subscription_configurations (
          id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
          email TEXT NOT NULL CHECK (email <> '' AND email = lower(btrim(email))),
          status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'inactive')),
          national JSONB,
          provincial JSONB,
          confirmation_token_hash TEXT,
          confirmation_expires_at TIMESTAMPTZ,
          cancellation_token_hash TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          confirmed_at TIMESTAMPTZ,
          cancelled_at TIMESTAMPTZ,
          CHECK (national IS NOT NULL OR provincial IS NOT NULL),
          CHECK (national IS NULL OR COALESCE((
            jsonb_typeof(national) = 'object' AND
            CASE national->>'mode'
              WHEN 'threshold' THEN
                national - 'mode' - 'targetPrice' = '{}'::jsonb AND
                jsonb_typeof(national->'targetPrice') = 'string' AND
                national->>'targetPrice' ~ '^[0-9]+(\\.[0-9]{1,4})?$' AND
                national->>'targetPrice' ~ '[1-9]'
              WHEN 'periodic' THEN
                national - 'mode' - 'frequency' = '{}'::jsonb AND
                COALESCE(national->>'frequency' IN ('daily', 'weekly'), false)
              ELSE false END
          ), false)),
          CHECK (provincial IS NULL OR COALESCE((
            jsonb_typeof(provincial) = 'object' AND
            COALESCE(jsonb_typeof(provincial->'provinceId') = 'string' AND
              provincial->>'provinceId' <> '' AND
              provincial->>'provinceId' = btrim(provincial->>'provinceId'), false) AND
            CASE provincial->>'mode'
              WHEN 'threshold' THEN
                provincial - 'provinceId' - 'mode' - 'targetPrice' = '{}'::jsonb AND
                jsonb_typeof(provincial->'targetPrice') = 'string' AND
                provincial->>'targetPrice' ~ '^[0-9]+(\\.[0-9]{1,4})?$' AND
                provincial->>'targetPrice' ~ '[1-9]'
              WHEN 'periodic' THEN
                provincial - 'provinceId' - 'mode' - 'frequency' = '{}'::jsonb AND
                COALESCE(provincial->>'frequency' IN ('daily', 'weekly'), false)
              ELSE false END
          ), false)),
          CHECK (confirmation_token_hash IS NULL OR confirmation_token_hash ~ '^[0-9a-f]{64}$'),
          CHECK (cancellation_token_hash IS NULL OR cancellation_token_hash ~ '^[0-9a-f]{64}$')
        );
        CREATE UNIQUE INDEX subscription_configurations_pending_email_idx
          ON subscription_configurations (email) WHERE status = 'pending';
        CREATE UNIQUE INDEX subscription_configurations_active_email_idx
          ON subscription_configurations (email) WHERE status = 'active';
        INSERT INTO subscription_schema_versions (version) VALUES (1);
      `);
    }
    const version2 = await client.query('SELECT 1 FROM subscription_schema_versions WHERE version = 2');
    if (version2.rowCount === 0) {
      await client.query(`
        CREATE TABLE subscription_cancellation_tokens (
          configuration_id BIGINT NOT NULL REFERENCES subscription_configurations(id),
          token_hash TEXT NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
          PRIMARY KEY (configuration_id, token_hash)
        );
        INSERT INTO subscription_cancellation_tokens (configuration_id, token_hash)
          SELECT id, cancellation_token_hash FROM subscription_configurations
          WHERE status IN ('pending', 'active') AND cancellation_token_hash IS NOT NULL;
        INSERT INTO subscription_schema_versions (version) VALUES (2);
      `);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
