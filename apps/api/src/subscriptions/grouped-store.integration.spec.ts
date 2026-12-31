import { strict as assert } from 'node:assert';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import { ensureDatabaseSchema } from '@gases/database';
import { DISPATCH_RESERVATIONS_SCHEMA } from '../alert-dispatch/consumer.module';
import { hashSubscriptionToken, migrateConfirmationAttempts } from './confirmation-mail';
import { migrateSubscriptions } from './migration';
import { PostgresGroupedStore } from './grouped-store';
import { migratePeriodicStore } from './periodic-store';

test('grouped claims commit before send, serialize and remain handled after rejection', {
  skip: !process.env.TEST_DATABASE_URL,
}, async () => {
  const schema = `grouped_test_${randomBytes(12).toString('hex')}`;
  const admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  let pool: Pool | undefined;
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path=${schema}` });
    await ensureDatabaseSchema(pool);
    await migrateSubscriptions(pool);
    await migrateConfirmationAttempts(pool);
    await pool.query(DISPATCH_RESERVATIONS_SCHEMA);
    await migratePeriodicStore(pool);
    const configRow = await pool.query<{ id: string }>(`INSERT INTO subscription_configurations
      (email, status, confirmed_at, national, provincial)
      VALUES ('grouped@example.com', 'active', '2026-01-01T10:00:00Z',
        '{"mode":"threshold","targetPrice":"1"}',
        '{"provinceId":"01","mode":"periodic","frequency":"daily"}') RETURNING id::text`);
    const config = { id: configRow.rows[0].id, email: 'grouped@example.com' };
    const now = new Date('2026-01-09T12:00:00Z');
    const snapshots = await pool.query<{ id: string }>(`INSERT INTO geoportal_snapshots
      (retrieved_at, source_date, source_url, payload) VALUES
      ('2026-01-09T10:00:00Z', '2026-01-09', 'test', '{}'),
      ('2026-01-09T11:00:00Z', '2026-01-09', 'test', '{}'),
      ('2026-01-06T10:00:00Z', '2026-01-06', 'test', '{}') RETURNING id::text`);
    const ids = snapshots.rows.map(row => row.id);
    await pool.query(`INSERT INTO alert_dispatch_events (snapshot_id, created_at) VALUES
      ($1, '2026-01-09T10:00:00Z'), ($2, '2026-01-09T11:00:00Z'),
      ($3, '2026-01-06T10:00:00Z')`, ids);
    const periods = [{ scope: 'provincial' as const, frequency: 'daily' as const, period: '2026-01-09' }];
    const store = new PostgresGroupedStore(pool);
    const manual = await store.reserveAndSend(config, [], [], now, async reservation => {
      assert.equal(reservation.preferences.national?.mode, 'threshold');
      assert.equal(reservation.preferences.provincial?.mode, 'periodic');
      assert.deepEqual(reservation.scopes, []);
      assert.equal((await pool!.query('SELECT 1 FROM subscription_manual_attempt_details')).rowCount, 1);
      assert.equal((await pool!.query('SELECT 1 FROM subscription_periodic_periods')).rowCount, 0);
      assert.equal((await pool!.query('SELECT 1 FROM alert_dispatch_reservations')).rowCount, 0);
      return 'accepted';
    }, true);
    assert.deepEqual(manual, { status: 'attempted', outcome: 'accepted', snapshotIds: [], scopes: [] });
    let release!: () => void;
    let entered!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    const sending = new Promise<void>(resolve => { entered = resolve; });
    const first = store.reserveAndSend(config, ids, periods, now, async reservation => {
      assert.deepEqual(reservation.snapshotIds, ids.slice(0, 2));
      assert.deepEqual(reservation.scopes, ['provincial']);
      const token = await pool!.query('SELECT 1 FROM subscription_cancellation_tokens WHERE token_hash = $1',
        [hashSubscriptionToken(reservation.cancellationToken)]);
      assert.equal(token.rowCount, 1);
      assert.equal((await pool!.query('SELECT 1 FROM alert_dispatch_reservations')).rowCount, 2);
      entered();
      await waiting;
      return 'rejected';
    });
    await sending;
    const concurrent = store.reserveAndSend(config, ids, periods, now, async () => {
      assert.fail('duplicate send');
    });
    release();
    assert.deepEqual(await first, { status: 'attempted', outcome: 'rejected', snapshotIds: ids.slice(0, 2), scopes: ['provincial'] });
    assert.deepEqual(await concurrent, { status: 'skipped', reason: 'not-due' });
    const attempts = await pool.query('SELECT outcome FROM subscription_mail_attempts');
    assert.deepEqual(attempts.rows.map(row => row.outcome).sort(), ['accepted', 'rejected']);
    assert.equal((await pool.query('SELECT 1 FROM subscription_periodic_attempt_details')).rowCount, 1);
    assert.equal((await pool.query('SELECT 1 FROM subscription_threshold_attempt_details')).rowCount, 2);
    await pool.query("UPDATE alert_dispatch_events SET status = 'pending', created_at = '2026-01-09T11:00:00Z' WHERE snapshot_id = $1", [ids[2]]);
    const uncertain = await store.reserveAndSend(config, [ids[2]], [], now, async () => { throw new Error('lost'); });
    assert.deepEqual(uncertain, { status: 'attempted', outcome: 'uncertain', snapshotIds: [ids[2]], scopes: [] });
    assert.deepEqual(await store.reserveAndSend(config, [], [], now, async () => 'accepted'),
      { status: 'skipped', reason: 'blocked' });
    assert.deepEqual(await store.reserveAndSend(config, [], [], now, async () => 'accepted', true),
      { status: 'skipped', reason: 'blocked' });
    await pool.query("UPDATE subscription_mail_attempts SET outcome = 'rejected', resolved_at = now() WHERE outcome = 'uncertain'");
    await pool.query("UPDATE subscription_configurations SET status = 'inactive' WHERE id = $1", [config.id]);
    assert.deepEqual(await store.reserveAndSend(config, [], [], now, async () => {
      assert.fail('cancelled subscription must not receive mail');
    }, true), { status: 'skipped', reason: 'inactive' });
  } finally {
    await pool?.end();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
  }
});
