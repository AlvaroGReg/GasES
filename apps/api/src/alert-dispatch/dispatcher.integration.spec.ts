import { strict as assert } from 'node:assert';
import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { Pool } from 'pg';
import { ensureDatabaseSchema } from '@gases/database';
import { INestApplication, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { SUBSCRIPTIONS_SCHEMA, SubscriptionsController, SubscriptionsService } from '../subscriptions';
import { NotificationMessage } from './contracts';
import { AlertDispatcher } from './core';
import { PostgresDispatchData } from './data';
import { PostgresDispatchStore } from './store';

// Optional: TEST_DATABASE_URL must point to a disposable test database.
// Every pool connection uses a randomly named schema, including the lock session.
test('real PostgreSQL dispatch groups, enforces cooldown and preserves uncertain attempts', {
  skip: !process.env.TEST_DATABASE_URL,
}, async () => {
  const schema = `dispatch_test_${randomBytes(12).toString('hex')}`;
  const admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  let pool: Pool | undefined;
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path=${schema}` });
    await ensureDatabaseSchema(pool);
    await pool.query(SUBSCRIPTIONS_SCHEMA);
    const migration = await readFile(join(process.cwd(), 'src/alert-dispatch/schema.sql'), 'utf8');
    await pool.query(migration.slice(migration.indexOf('CREATE TABLE alert_dispatch_attempts')));

    const token = 'a'.repeat(43);
    const hash = createHash('sha256').update(token).digest('hex');
    await pool.query(`INSERT INTO subscriptions (email, province_id, target_price, cancellation_token_hash)
      VALUES ('GROUP@example.com', '01', 2, 'one'), ('group@example.com', '02', 2, 'two'),
             ('uncertain@example.com', '01', 2, 'three'),
             ('cancel@example.com', '01', 2, $1)`, [hash]);
    const service = new SubscriptionsService();
    // Inject the schema-scoped pool without changing production environment variables.
    const servicePool = (service as unknown as { pool: Pool }).pool;
    (service as unknown as { pool: Pool }).pool = pool;
    await servicePool.end();
    await service.cancel({ cancellationToken: token });

    const now = new Date();
    const source = new Date(now.getTime() - 60 * 60 * 1000);
    // Avoid the historical-backfill midnight sentinel.
    if (source.getUTCHours() === 0 && source.getUTCMinutes() === 0 && source.getUTCSeconds() === 0) {
      source.setUTCSeconds(1);
    }
    const sourceDate = `${String(source.getUTCDate()).padStart(2, '0')}/${String(source.getUTCMonth() + 1).padStart(2, '0')}/${source.getUTCFullYear()} ${String(source.getUTCHours()).padStart(2, '0')}:${String(source.getUTCMinutes()).padStart(2, '0')}:${String(source.getUTCSeconds()).padStart(2, '0')}`;
    const url = 'https://sedeaplicaciones.minetur.gob.es/ServiciosRESTCarburantes/PreciosCarburantes/EstacionesTerrestres/FiltroProducto/7';
    async function event(): Promise<string> {
      const result = await pool!.query<{ id: string }>(`INSERT INTO geoportal_snapshots
        (retrieved_at, source_date, source_url, payload)
        VALUES (now(), $1, $2, $3) RETURNING id::text`,
      [sourceDate, url, JSON.stringify({ Fecha: sourceDate, ResultadoConsulta: 'OK', ListaEESSPrecio: [] })]);
      const id = result.rows[0].id;
      await pool!.query("INSERT INTO station_observations (snapshot_id, province_id, price) VALUES ($1, '01', 1), ($1, '02', 1.2)", [id]);
      await pool!.query('INSERT INTO alert_dispatch_events (snapshot_id) VALUES ($1)', [id]);
      return id;
    }

    const sent: NotificationMessage[] = [];
    const dispatcher = new AlertDispatcher(new PostgresDispatchStore(pool), new PostgresDispatchData(pool), {
      async send(message) {
        sent.push(message);
        if (message.email === 'uncertain@example.com') throw new Error('SMTP acceptance unknown');
        return 'accepted';
      },
    }, { enabled: true, verifiedSourceTimeZone: 'UTC' }, () => now);
    const first = await event();
    await dispatcher.run();
    assert.equal(sent.length, 2);
    assert.equal(sent.find(message => message.email === 'group@example.com')?.alerts.length, 2);
    assert.equal(sent.some(message => message.email === 'cancel@example.com'), false);
    let attempts = await pool.query('SELECT email, status FROM alert_dispatch_attempts ORDER BY email');
    assert.deepEqual(attempts.rows, [
      { email: 'group@example.com', status: 'accepted' },
      { email: 'uncertain@example.com', status: 'uncertain' },
    ]);

    // Reprocessing the same event and processing new data during cooldown are harmless.
    await pool.query("UPDATE alert_dispatch_events SET status = 'pending' WHERE snapshot_id = $1", [first]);
    await event();
    await dispatcher.run();
    assert.equal(sent.length, 2);
    await pool.query("UPDATE alert_dispatch_attempts SET finished_at = $1::timestamptz - interval '7 days' WHERE status = 'accepted'", [now]);
    await event();
    await dispatcher.run();
    assert.equal(sent.length, 3);
    assert.equal(sent[2].email, 'group@example.com');
    attempts = await pool.query("SELECT email, status FROM alert_dispatch_attempts WHERE status = 'uncertain'");
    assert.deepEqual(attempts.rows, [{ email: 'uncertain@example.com', status: 'uncertain' }]);
    const cancelled = await pool.query("SELECT cancelled_at IS NOT NULL AS cancelled FROM subscriptions WHERE email = 'cancel@example.com'");
    assert.equal(cancelled.rows[0].cancelled, true);
  } finally {
    await pool?.end();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
  }
});

test('concurrent dispatch and cancellation are serialized while SMTP is in flight', {
  skip: !process.env.TEST_DATABASE_URL,
}, async () => {
  const schema = `dispatch_test_${randomBytes(12).toString('hex')}`;
  const admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  let pool: Pool | undefined;
  let app: INestApplication | undefined;
  let releaseSend!: () => void;
  const sendMayFinish = new Promise<void>(resolve => { releaseSend = resolve; });
  let sendStarted!: () => void;
  const sending = new Promise<void>(resolve => { sendStarted = resolve; });
  let firstRun: Promise<void> | undefined;
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path=${schema}` });
    await ensureDatabaseSchema(pool);
    await pool.query(SUBSCRIPTIONS_SCHEMA);
    const migration = await readFile(join(process.cwd(), 'src/alert-dispatch/schema.sql'), 'utf8');
    await pool.query(migration.slice(migration.indexOf('CREATE TABLE alert_dispatch_attempts')));
    const token = 'b'.repeat(43);
    const hash = createHash('sha256').update(token).digest('hex');
    await pool.query(`INSERT INTO subscriptions (email, province_id, target_price, cancellation_token_hash)
      VALUES ('concurrent@example.com', '01', 2, $1)`, [hash]);
    const service = new SubscriptionsService();
    const originalPool = (service as unknown as { pool: Pool }).pool;
    (service as unknown as { pool: Pool }).pool = pool;
    await originalPool.end();
    @Module({
      controllers: [SubscriptionsController],
      providers: [{ provide: SubscriptionsService, useValue: {
        tokenLimit: async () => undefined,
        cancelToken: (body: { token: string }) => service.cancel({ cancellationToken: body.token }),
      } }],
    })
    class TestModule {}
    app = await NestFactory.create(TestModule, { logger: false });
    await app.listen(0, '127.0.0.1');
    const address = await app.getUrl();
    const cancel = () => fetch(`${address}/subscriptions/cancel`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token }),
    });

    const now = new Date();
    const source = new Date(now.getTime() - 60 * 60 * 1000);
    if (source.getUTCHours() === 0 && source.getUTCMinutes() === 0 && source.getUTCSeconds() === 0) {
      source.setUTCSeconds(1);
    }
    const sourceDate = `${String(source.getUTCDate()).padStart(2, '0')}/${String(source.getUTCMonth() + 1).padStart(2, '0')}/${source.getUTCFullYear()} ${String(source.getUTCHours()).padStart(2, '0')}:${String(source.getUTCMinutes()).padStart(2, '0')}:${String(source.getUTCSeconds()).padStart(2, '0')}`;
    const url = 'https://sedeaplicaciones.minetur.gob.es/ServiciosRESTCarburantes/PreciosCarburantes/EstacionesTerrestres/FiltroProducto/7';
    async function event(): Promise<void> {
      const result = await pool!.query<{ id: string }>(`INSERT INTO geoportal_snapshots
        (retrieved_at, source_date, source_url, payload)
        VALUES (now(), $1, $2, $3) RETURNING id::text`,
      [sourceDate, url, JSON.stringify({ Fecha: sourceDate, ResultadoConsulta: 'OK', ListaEESSPrecio: [] })]);
      const id = result.rows[0].id;
      await pool!.query("INSERT INTO station_observations (snapshot_id, province_id, price) VALUES ($1, '01', 1)", [id]);
      await pool!.query('INSERT INTO alert_dispatch_events (snapshot_id) VALUES ($1)', [id]);
    }
    await event();
    let sends = 0;
    const mail = {
      async send(): Promise<'accepted'> {
        sends++;
        sendStarted();
        await sendMayFinish;
        return 'accepted';
      },
    };
    const dispatcher = () => new AlertDispatcher(
      new PostgresDispatchStore(pool!), new PostgresDispatchData(pool!), mail,
      { enabled: true, verifiedSourceTimeZone: 'UTC' }, () => now,
    );
    firstRun = dispatcher().run();
    await Promise.race([sending, firstRun.then(() => { throw new Error('Dispatch finished before sending'); })]);
    // A different store and connection cannot dispatch while the first holds its lock.
    await dispatcher().run();
    assert.equal(sends, 1);
    assert.equal((await cancel()).status, 503);
    const active = await pool.query("SELECT cancelled_at FROM subscriptions WHERE email = 'concurrent@example.com'");
    assert.equal(active.rows[0].cancelled_at, null);

    releaseSend();
    await firstRun;
    firstRun = undefined;
    assert.equal((await cancel()).status, 204);
    await event();
    await dispatcher().run();
    assert.equal(sends, 1);
    const attempts = await pool.query('SELECT status FROM alert_dispatch_attempts');
    assert.deepEqual(attempts.rows, [{ status: 'accepted' }]);
    const cancelled = await pool.query("SELECT cancelled_at IS NOT NULL AS cancelled FROM subscriptions WHERE email = 'concurrent@example.com'");
    assert.equal(cancelled.rows[0].cancelled, true);
  } finally {
    releaseSend();
    await firstRun?.catch(() => {});
    await app?.close();
    await pool?.end();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
  }
});
