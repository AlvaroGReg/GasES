import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Pool } from 'pg';
import { SubscriptionsController, SubscriptionsService } from '../subscriptions';
import { preparePendingForMail } from './configuration-repository';
import { ConfirmationMail, migrateConfirmationAttempts, PostgresConfirmationReservation } from './confirmation-mail';
import { migrateSubscriptions } from './migration';
import { cancellationRequestRateLimitSchema, creationRateLimitSchema, endpointRateLimitSchema } from './rate-limit';
import { CancellationRequestMail } from './cancellation-request-mail';

test('HTTP lifecycle sends only simulated confirmation and requires explicit actions', { skip: !process.env.TEST_DATABASE_URL }, async () => {
  const schema = `lifecycle_http_${randomBytes(10).toString('hex')}`;
  const admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path=${schema}` });
  let app: Awaited<ReturnType<typeof NestFactory.create>> | undefined;
  try {
    await migrateSubscriptions(pool);
    await pool.query(creationRateLimitSchema);
    await pool.query(endpointRateLimitSchema);
    await pool.query(cancellationRequestRateLimitSchema);
    await migrateConfirmationAttempts(pool);
    const messages: string[] = [];
    const mail = new ConfirmationMail(new PostgresConfirmationReservation(pool, preparePendingForMail), {
      async send(message) { messages.push(message.text); return 'accepted'; },
    }, 'http://localhost:5173/');
    const service = new SubscriptionsService(mail);
    const original = (service as unknown as { pool: Pool }).pool;
    (service as unknown as { pool: Pool }).pool = pool;
    (service as unknown as { cancellationRequestMail: CancellationRequestMail }).cancellationRequestMail =
      new CancellationRequestMail(pool, {
        async send(message) { messages.push(message.text); return 'accepted'; },
      }, 'http://localhost:5173/');
    await original.end();
    @Module({ controllers: [SubscriptionsController], providers: [{ provide: SubscriptionsService, useValue: {
      create: service.create.bind(service), confirm: service.confirm.bind(service),
      cancelToken: service.cancelToken.bind(service), tokenLimit: service.tokenLimit.bind(service),
      requestCancellation: service.requestCancellation.bind(service),
    } }] })
    class TestModule {}
    app = await NestFactory.create(TestModule, { logger: false });
    await app.listen(0, '127.0.0.1');
    const base = await app.getUrl();
    const post = (route: string, body: unknown) => fetch(`${base}/subscriptions${route}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const input = { email: 'User@example.com', national: { mode: 'threshold', targetPrice: '1.25' }, provincial: null };
    const created = await post('', input);
    assert.equal(created.status, 202);
    assert.equal(created.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await created.json(), { message: 'If eligible, further instructions will be sent.' });
    assert.equal(messages.length, 1);
    const request = await post('/cancellation-request', { email: ' User@example.com ' });
    assert.equal(request.status, 202);
    assert.equal(request.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await request.json(), { message: 'If eligible, further instructions will be sent.' });
    assert.equal(messages.length, 2);
    assert.equal((await pool.query("SELECT status FROM subscription_configurations WHERE email = 'user@example.com'")).rows[0].status, 'pending');
    const requestToken = /#\/cancelar#token=([A-Za-z0-9_-]{43})/.exec(messages[1])![1];
    const unknownRequest = await post('/cancellation-request', { email: 'nobody@example.com' });
    assert.equal(unknownRequest.status, 202);
    assert.deepEqual(await unknownRequest.json(), { message: 'If eligible, further instructions will be sent.' });
    assert.equal(messages.length, 2, 'unknown addresses do not send mail');
    const token = (route: string) => new RegExp(`#/${route}#token=([A-Za-z0-9_-]{43})`).exec(messages.at(-1)!)![1];
    const oldConfirm = token('confirmar');
    assert.equal((await pool.query("SELECT status FROM subscription_configurations")).rows[0].status, 'pending');
    await post('', { ...input, national: { mode: 'periodic', frequency: 'daily' } });
    const confirmation = token('confirmar');
    const cancellation = token('cancelar');
    assert.equal((await post('/confirm', { token: oldConfirm })).status, 400);
    const results = await Promise.all([post('/confirm', { token: confirmation }), post('/confirm', { token: confirmation })]);
    assert.deepEqual(results.map((r) => r.status).sort(), [204, 400]);
    assert.equal((await post('', input)).status, 202);
    assert.equal(messages.length, 3);
    assert.equal((await pool.query('SELECT national FROM subscription_configurations WHERE status = $1', ['active'])).rows[0].national.frequency, 'daily');
    assert.equal((await post('/cancel', { token: cancellation })).status, 204);
    assert.equal((await post('/cancel', { token: requestToken })).status, 204);
    assert.equal((await post('/cancel', { token: cancellation })).status, 204);
    assert.equal((await pool.query('SELECT status FROM subscription_configurations')).rows[0].status, 'inactive');
    assert.equal(messages.length, 3, 'cancellation sends no follow-up email');
  } finally {
    await app?.close();
    await pool.end();
    await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
    await admin.end();
  }
});
