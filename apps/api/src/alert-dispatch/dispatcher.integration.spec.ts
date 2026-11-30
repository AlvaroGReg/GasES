import { strict as assert } from 'node:assert';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import { ensureDatabaseSchema } from '@gases/database';
import { migrateSubscriptions } from '../subscriptions/migration';
import { migrateConfirmationAttempts } from '../subscriptions/confirmation-mail';
import { CancellationUnavailableError, SubscriptionConfigurationRepository } from '../subscriptions/configuration-repository';
import { DISPATCH_ATTEMPTS_SCHEMA } from './consumer.module';
import { NotificationMessage } from './contracts';
import { PostgresDispatchStore } from './store';
import { PostgresDispatchData } from './data';
import { AlertDispatcher } from './core';

test('durable reservations respect confirmation, cancellation and unresolved delivery', {
  skip: !process.env.TEST_DATABASE_URL,
}, async () => {
  const schema = `dispatch_test_${randomBytes(12).toString('hex')}`;
  const admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  let pool: Pool | undefined;
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path=${schema}` });
    await ensureDatabaseSchema(pool);
    await migrateSubscriptions(pool);
    await migrateConfirmationAttempts(pool);
    await pool.query(DISPATCH_ATTEMPTS_SCHEMA);
    await pool.query(DISPATCH_ATTEMPTS_SCHEMA);
    const config = await pool.query<{ id: string }>(`
      INSERT INTO subscription_configurations (email, status, national, confirmed_at)
      VALUES ('user@example.com', 'active', '{"mode":"periodic","frequency":"daily"}', '2026-01-02')
      RETURNING id::text`);
    const id = config.rows[0].id;
    const token = 'a'.repeat(64);
    await pool.query('INSERT INTO subscription_cancellation_tokens VALUES ($1, $2)', [id, token]);
    async function event(retrieved: string, created: string): Promise<string> {
      const snapshot = await pool!.query<{ id: string }>(`
        INSERT INTO geoportal_snapshots (retrieved_at, source_date, source_url, payload)
        VALUES ($1, '01/01/2026 12:00:00', 'test', '{}') RETURNING id::text`, [retrieved]);
      await pool!.query('INSERT INTO alert_dispatch_events (snapshot_id, created_at) VALUES ($1, $2)', [snapshot.rows[0].id, created]);
      return snapshot.rows[0].id;
    }
    const before = await event('2026-01-01', '2026-01-03');
    const equal = await event('2026-01-03', '2026-01-02');
    const first = await event('2026-01-03', '2026-01-03');
    const second = await event('2026-01-04', '2026-01-04');
    const third = await event('2026-01-05', '2026-01-05');
    const message: NotificationMessage = { email: 'user@example.com', alerts: [{
      subscriptionId: id, provinceId: '01', nationalTarget: null, provincialTarget: '1', national: null, provincial: null,
    }] };
    const store = new PostgresDispatchStore(pool);
    const repository = new SubscriptionConfigurationRepository(pool);
    await store.withExclusiveLock(async () => {
      const next = await store.nextEvent();
      assert.equal(next?.snapshotId, equal);
      assert.equal(next?.createdAt.toISOString(), '2026-01-02T00:00:00.000Z');
      assert.equal(next?.retrievedAt.toISOString(), '2026-01-03T00:00:00.000Z');
      await assert.rejects(repository.cancel(token), CancellationUnavailableError);
      assert.equal(await store.reserve(before, message, new Date()), null);
      assert.equal(await store.reserve(equal, message, new Date()), null);
      assert.equal(await store.reserve(first, { ...message, email: 'other@example.com' }, new Date()), null);
      const attempt = await store.reserve(first, message, new Date());
      assert.ok(attempt);
      assert.equal(await store.reserve(second, message, new Date()), null);
      await store.finishAttempt(attempt, 'accepted', new Date());
      assert.equal(await store.reserve(first, message, new Date()), null);
      const nextAttempt = await store.reserve(second, message, new Date());
      assert.ok(nextAttempt); // No seven-day cooldown.
      await store.finishAttempt(nextAttempt, 'uncertain', new Date());
      assert.equal(await store.reserve(third, message, new Date()), null);
    });
    await pool.query("DELETE FROM alert_dispatch_attempts WHERE status = 'accepted'");
    await store.withExclusiveLock(async () => {
      assert.equal(await store.reserve(first, message, new Date()), null);
    });
    await pool.query("UPDATE alert_dispatch_attempts SET status = 'rejected' WHERE status = 'uncertain'");
    assert.equal(await repository.cancel(token), true);
    await store.withExclusiveLock(async () => {
      assert.equal(await store.reserve(third, message, new Date()), null);
    });
  } finally {
    await pool?.end();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
  }
});

test('real dispatchers serialize live events, deduplicate replays and respect cancellation', {
  skip: !process.env.TEST_DATABASE_URL,
}, async () => {
  const schema = `dispatch_test_${randomBytes(12).toString('hex')}`;
  const admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  let pool: Pool | undefined;
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path=${schema}` });
    await ensureDatabaseSchema(pool);
    await migrateSubscriptions(pool);
    await migrateConfirmationAttempts(pool);
    await pool.query(DISPATCH_ATTEMPTS_SCHEMA);
    const now = new Date();
    const confirmed = new Date(now.getTime() - 86400000);
    const configs = await pool.query<{ id: string; email: string }>(`
      INSERT INTO subscription_configurations (email, status, national, provincial, confirmed_at)
      VALUES
        ('active@example.com', 'active', '{"mode":"threshold","targetPrice":"2"}',
          '{"provinceId":"02","mode":"threshold","targetPrice":"2"}', $1),
        ('pending@example.com', 'pending', '{"mode":"threshold","targetPrice":"2"}', NULL, NULL)
      RETURNING id::text, email`, [confirmed]);
    const activeId = configs.rows.find(row => row.email === 'active@example.com')!.id;
    const token = 'b'.repeat(64);
    await pool.query('INSERT INTO subscription_cancellation_tokens VALUES ($1, $2)', [activeId, token]);

    const sourceDate = `${String(now.getUTCDate()).padStart(2, '0')}/${String(now.getUTCMonth() + 1).padStart(2, '0')}/${now.getUTCFullYear()} 12:00:00`;
    const liveUrl = 'https://sedeaplicaciones.minetur.gob.es/ServiciosRESTCarburantes/PreciosCarburantes/EstacionesTerrestres/FiltroProducto/7';
    async function snapshot(province: string, price: number, offset: number, signal: boolean): Promise<string> {
      const time = new Date(now.getTime() + offset);
      const result = await pool!.query<{ id: string }>(`
        INSERT INTO geoportal_snapshots (retrieved_at, source_date, source_url, payload)
        VALUES ($1, $2, $3, $4::jsonb) RETURNING id::text`,
      [time, sourceDate, liveUrl, JSON.stringify({ Fecha: sourceDate, ResultadoConsulta: 'OK', ListaEESSPrecio: [] })]);
      const id = result.rows[0].id;
      await pool!.query('INSERT INTO station_observations (snapshot_id, province_id, price) VALUES ($1, $2, $3)', [id, province, price]);
      if (signal) await pool!.query('INSERT INTO alert_dispatch_events (snapshot_id, created_at) VALUES ($1, $2)', [id, time]);
      return id;
    }

    // Province 02 is retained as context while only province 01 receives updates.
    await snapshot('02', 1.4, -3000, false);
    const first = await snapshot('01', 1, -2000, true);
    const sent: NotificationMessage[] = [];
    let releaseSend!: () => void;
    let enteredSend!: () => void;
    const entered = new Promise<void>(resolve => { enteredSend = resolve; });
    const release = new Promise<void>(resolve => { releaseSend = resolve; });
    const mail = { async send(message: NotificationMessage): Promise<'accepted'> {
      sent.push(message);
      if (sent.length === 1) { enteredSend(); await release; }
      return 'accepted';
    } };
    const dispatcher = () => new AlertDispatcher(new PostgresDispatchStore(pool!), new PostgresDispatchData(pool!), mail,
      { enabled: true }, () => now);
    const firstRun = dispatcher().run();
    await entered;
    try {
      await dispatcher().run();
      assert.equal(sent.length, 1);
    } finally {
      releaseSend();
      await firstRun;
    }
    assert.equal(sent[0].email, 'active@example.com');
    assert.equal(sent[0].alerts[0].nationalTarget, '2');
    assert.equal(sent[0].alerts[0].provincialTarget, null);
    assert.equal(sent[0].alerts[0].national?.price, 1.2);
    assert.equal(sent[0].alerts[0].provincial?.price, 1.4);
    assert.equal(sent[0].alerts[0].provincial?.sourceDate, sourceDate);

    // Requeue the same event, then ingest a new qualifying update immediately.
    await pool.query("UPDATE alert_dispatch_events SET status = 'pending', finished_at = NULL WHERE snapshot_id = $1", [first]);
    const second = await snapshot('01', 0.8, -1000, true);
    await Promise.all([dispatcher().run(), dispatcher().run()]);
    assert.equal(sent.length, 2);
    assert.equal(sent[1].alerts[0].national?.price, 1.1);
    assert.equal(sent[1].alerts[0].provincial?.price, 1.4);
    const attempts = await pool.query<{ snapshot_id: string; status: string; email: string }>(
      'SELECT snapshot_id::text, status, email FROM alert_dispatch_attempts ORDER BY snapshot_id');
    assert.deepEqual(attempts.rows, [
      { snapshot_id: first, status: 'accepted', email: 'active@example.com' },
      { snapshot_id: second, status: 'accepted', email: 'active@example.com' },
    ]);

    assert.equal(await new SubscriptionConfigurationRepository(pool).cancel(token), true);
    const third = await snapshot('01', 0.7, -500, true);
    await dispatcher().run();
    assert.equal(sent.length, 2);
    const event = await pool.query<{ status: string }>('SELECT status FROM alert_dispatch_events WHERE snapshot_id = $1', [third]);
    assert.equal(event.rows[0].status, 'complete');
    assert.equal((await pool.query('SELECT 1 FROM alert_dispatch_attempts WHERE snapshot_id = $1', [third])).rowCount, 0);
  } finally {
    await pool?.end();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
  }
});
