import { strict as assert } from 'node:assert';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import { ensureDatabaseSchema } from '@gases/database';
import { DISPATCH_ATTEMPTS_SCHEMA } from '../alert-dispatch/consumer.module';
import { migrateSubscriptions } from './migration';
import { migrateConfirmationAttempts } from './confirmation-mail';
import { migratePeriodicStore } from './periodic-store';
import { pruneResolvedAttempts } from './attempt-retention';

test('retention removes only old resolved details and preserves deduplication ledgers', {
  skip: !process.env.TEST_DATABASE_URL,
}, async () => {
  const schema = `retention_${randomBytes(12).toString('hex')}`;
  const admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  let pool: Pool | undefined;
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path=${schema}` });
    await ensureDatabaseSchema(pool);
    await migrateSubscriptions(pool);
    await migrateConfirmationAttempts(pool);
    await migratePeriodicStore(pool);
    await pool.query(DISPATCH_ATTEMPTS_SCHEMA);
    const config = await pool.query<{ id: string }>(`INSERT INTO subscription_configurations (email, national)
      VALUES ('user@example.com', '{"mode":"periodic","frequency":"daily"}') RETURNING id::text`);
    const id = config.rows[0].id;
    await pool.query("INSERT INTO subscription_periodic_periods VALUES ($1, 'national', '2026-01-01')", [id]);
    const old = randomUUID(), recent = randomUUID(), reserved = randomUUID(), uncertain = randomUUID();
    await pool.query(`INSERT INTO subscription_mail_attempts (id, email, kind, outcome, resolved_at) VALUES
      ($1, 'old@example.com', 'price', 'accepted', now() - interval '91 days'),
      ($2, 'recent@example.com', 'confirmation', 'rejected', now() - interval '89 days'),
      ($3, 'reserved@example.com', 'price', 'reserved', NULL),
      ($4, 'uncertain@example.com', 'price', 'uncertain', NULL)`, [old, recent, reserved, uncertain]);
    await pool.query("UPDATE subscription_mail_attempts SET created_at = now() - interval '100 days'");
    await pool.query(`INSERT INTO subscription_periodic_attempt_details VALUES ($1, $2, 'national', '2026-01-01')`, [old, id]);
    const snapshot = await pool.query<{ id: string }>(`INSERT INTO geoportal_snapshots
      (retrieved_at, source_date, source_url, payload) VALUES (now(), '01/01/2026 00:00:00', 'test', '{}') RETURNING id::text`);
    const sid = snapshot.rows[0].id;
    await pool.query('INSERT INTO alert_dispatch_events (snapshot_id, created_at) VALUES ($1, now())', [sid]);
    await pool.query('INSERT INTO alert_dispatch_reservations VALUES ($1, $2)', [sid, id]);
    await pool.query(`INSERT INTO alert_dispatch_attempts (snapshot_id, email, message, status, created_at, finished_at) VALUES
      ($1, 'old@example.com', $2, 'accepted', now() - interval '100 days', now() - interval '91 days'),
      ($1, 'unverified@example.com', '{"alerts":[{"subscriptionId":"999999"}]}', 'rejected', now() - interval '100 days', now() - interval '91 days'),
      ($1, 'recent@example.com', $2, 'rejected', now() - interval '100 days', now() - interval '89 days'),
      ($1, 'reserved@example.com', $2, 'reserved', now() - interval '100 days', NULL),
      ($1, 'uncertain@example.com', $2, 'uncertain', now() - interval '100 days', now() - interval '91 days')`,
    [sid, JSON.stringify({ alerts: [{ subscriptionId: id }] })]);
    await pruneResolvedAttempts(pool);
    await pruneResolvedAttempts(pool);
    assert.deepEqual((await pool.query('SELECT email FROM subscription_mail_attempts ORDER BY email')).rows.map(r => r.email),
      ['recent@example.com', 'reserved@example.com', 'uncertain@example.com']);
    assert.deepEqual((await pool.query('SELECT email FROM alert_dispatch_attempts ORDER BY email')).rows.map(r => r.email),
      ['recent@example.com', 'reserved@example.com', 'uncertain@example.com', 'unverified@example.com']);
    assert.equal((await pool.query('SELECT 1 FROM subscription_periodic_attempt_details')).rowCount, 0);
    assert.equal((await pool.query('SELECT 1 FROM subscription_periodic_periods')).rowCount, 1);
    assert.equal((await pool.query('SELECT 1 FROM alert_dispatch_reservations')).rowCount, 1);
  } finally {
    await pool?.end();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
  }
});
