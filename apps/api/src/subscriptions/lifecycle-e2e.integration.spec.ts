import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ensureDatabaseSchema } from '@gases/database';
import { Pool } from 'pg';
import { SubscriptionsController, SubscriptionsService } from '../subscriptions';
import { PriceDataService } from '../price-data.service';
import { DISPATCH_RESERVATIONS_SCHEMA } from '../alert-dispatch/consumer.module';
import { PostgresDispatchData } from '../alert-dispatch/data';
import { PostgresDispatchStore } from '../alert-dispatch/store';
import { preparePendingForMail } from './configuration-repository';
import { ConfirmationMail, ConfirmationOutcome, migrateConfirmationAttempts, PostgresConfirmationReservation } from './confirmation-mail';
import { GroupedScheduler } from './grouped-scheduler';
import { PostgresGroupedStore } from './grouped-store';
import { renderGroupedMessage } from './grouped-message';
import { migrateSubscriptions } from './migration';
import { migratePeriodicStore, PostgresPeriodicStore } from './periodic-store';
import { creationRateLimitSchema, endpointRateLimitSchema } from './rate-limit';

test('HTTP subscription through grouped notifications and cancellation with PostgreSQL', {
  skip: !process.env.TEST_DATABASE_URL,
}, async () => {
  const schema = `lifecycle_e2e_${randomBytes(10).toString('hex')}`;
  const admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path=${schema}` });
  let app: Awaited<ReturnType<typeof NestFactory.create>> | undefined;
  try {
    await ensureDatabaseSchema(pool);
    await migrateSubscriptions(pool);
    await pool.query(creationRateLimitSchema);
    await pool.query(endpointRateLimitSchema);
    await migrateConfirmationAttempts(pool);
    await pool.query(DISPATCH_RESERVATIONS_SCHEMA);
    await migratePeriodicStore(pool);

    const messages: Array<{ to: string; subject: string; text: string }> = [];
    let outcome: ConfirmationOutcome = 'accepted';
    const transport = { async send(message: typeof messages[number]) { messages.push(message); return outcome; } };
    const mail = new ConfirmationMail(new PostgresConfirmationReservation(pool, preparePendingForMail), transport, 'http://localhost:5173/');
    const service = new SubscriptionsService(mail);
    const original = (service as unknown as { pool: Pool }).pool;
    (service as unknown as { pool: Pool }).pool = pool;
    await original.end();
    @Module({ controllers: [SubscriptionsController], providers: [{ provide: SubscriptionsService, useValue: {
      create: service.create.bind(service), confirm: service.confirm.bind(service),
      cancelToken: service.cancelToken.bind(service), tokenLimit: service.tokenLimit.bind(service),
    } }] })
    class TestModule {}
    app = await NestFactory.create(TestModule, { logger: false });
    await app.listen(0, '127.0.0.1');
    const base = await app.getUrl();
    const post = (route: string, body: unknown) => fetch(`${base}/subscriptions${route}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const token = (text: string, route: string) => new RegExp(`#/${route}#token=([A-Za-z0-9_-]{43})`).exec(text)![1];
    let now = new Date();
    const snapshot = async (time: Date, signal: boolean) => {
      const sourceDate = `${String(time.getUTCDate()).padStart(2, '0')}/${String(time.getUTCMonth() + 1).padStart(2, '0')}/${time.getUTCFullYear()} 12:00:00`;
      const row = await pool.query<{ id: string }>(`INSERT INTO geoportal_snapshots
        (retrieved_at, source_date, source_url, payload) VALUES ($1, $2, $3, $4) RETURNING id::text`,
      [time, sourceDate, 'https://energia.serviciosmin.gob.es/ServiciosRESTCarburantes/PreciosCarburantes/EstacionesTerrestres/FiltroProducto/7',
        JSON.stringify({ Fecha: sourceDate, ResultadoConsulta: 'OK', ListaEESSPrecio: [] })]);
      await pool.query("INSERT INTO station_observations (snapshot_id, province_id, province, price) VALUES ($1, '01', 'Test', 1)", [row.rows[0].id]);
      if (signal) await pool.query('INSERT INTO alert_dispatch_events (snapshot_id, created_at) VALUES ($1, $2)', [row.rows[0].id, time]);
    };
    await snapshot(new Date(now.getTime() - 10000), false);
    const prices = Object.create(PriceDataService.prototype) as PriceDataService;
    (prices as unknown as { pool: Pool }).pool = pool;
    const scheduler = new GroupedScheduler(new PostgresDispatchStore(pool), new PostgresDispatchData(pool),
      new PostgresPeriodicStore(pool), new PostgresGroupedStore(pool), async (configuration, alerts, reservation, at) =>
        transport.send(renderGroupedMessage({
          email: configuration.email, alerts: alerts?.alerts, summaryScopes: reservation.scopes,
          references: await prices.latestForSummary(at), provinceId: configuration.provincial?.provinceId ?? null,
          cancellationUrl: `http://localhost:5173/#/cancelar#token=${reservation.cancellationToken}`, now: at,
        })), () => now);
    assert.equal((await post('', { email: 'User@example.com',
      national: { mode: 'threshold', targetPrice: '1' },
      provincial: { provinceId: '01', mode: 'periodic', frequency: 'daily' } })).status, 202);
    assert.equal(messages.length, 1);
    const confirmation = token(messages[0].text, 'confirmar');
    await scheduler.run();
    assert.equal(messages.length, 1);
    assert.equal((await post('/confirm', { token: confirmation })).status, 204);
    await scheduler.run();
    assert.equal(messages.length, 1);

    now = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 1));
    await snapshot(new Date(now.getTime() - 1000), true);
    await scheduler.run();
    assert.equal(messages.length, 2);
    assert.match(messages[1].text, /Umbral nacional/);
    assert.match(messages[1].text, /provincial/i);
    const cancellation = token(messages[1].text, 'cancelar');
    await scheduler.run();
    assert.equal(messages.length, 2);

    now = new Date(now.getTime() + 86400000);
    outcome = 'rejected';
    await scheduler.run();
    assert.equal(messages.length, 3);
    await scheduler.run();
    assert.equal(messages.length, 3);
    assert.equal((await pool.query("SELECT outcome FROM subscription_mail_attempts WHERE kind = 'price' ORDER BY created_at DESC LIMIT 1")).rows[0].outcome, 'rejected');
    now = new Date(now.getTime() + 86400000);
    outcome = 'accepted';
    await snapshot(new Date(now.getTime() - 1000), true);
    await scheduler.run();
    assert.equal(messages.length, 4);
    assert.match(messages[3].text, /Umbral nacional/);
    now = new Date(now.getTime() + 86400000);
    outcome = 'uncertain';
    await scheduler.run();
    assert.equal(messages.length, 5);
    now = new Date(now.getTime() + 86400000);
    outcome = 'accepted';
    await snapshot(new Date(now.getTime() - 1000), true);
    await scheduler.run();
    assert.equal(messages.length, 5);
    assert.equal((await pool.query("SELECT count(*)::int AS count FROM subscription_mail_attempts WHERE outcome = 'uncertain'")).rows[0].count, 1);
    // Simulate an operator establishing a definite outcome before testing cancellation.
    await pool.query("UPDATE subscription_mail_attempts SET outcome = 'accepted', resolved_at = now() WHERE outcome = 'uncertain'");
    assert.equal((await post('/cancel', { token: cancellation })).status, 204);
    now = new Date(now.getTime() + 86400000);
    await snapshot(new Date(now.getTime() - 1000), true);
    await scheduler.run();
    assert.equal(messages.length, 5);
    assert.equal((await pool.query('SELECT status FROM subscription_configurations')).rows[0].status, 'inactive');
  } finally {
    await app?.close();
    await pool.end();
    await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
    await admin.end();
  }
});
