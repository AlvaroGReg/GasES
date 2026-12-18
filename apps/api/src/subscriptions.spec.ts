import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { groupedPriceTransport, SubscriptionsController, SubscriptionsService } from './subscriptions';
import { MailOutcome, ResendAdapter } from './email/resend';

test('price transport is disabled by default and validates Resend configuration when enabled', () => {
  assert.equal(groupedPriceTransport({}), null);
  assert.equal(groupedPriceTransport({ SUBSCRIPTION_PRICE_NOTIFICATIONS_ENABLED: 'false' }), null);
  assert.throws(() => groupedPriceTransport({ SUBSCRIPTION_PRICE_NOTIFICATIONS_ENABLED: 'true' }), /RESEND_API_KEY/);
  assert.ok(groupedPriceTransport({ SUBSCRIPTION_PRICE_NOTIFICATIONS_ENABLED: 'true',
    RESEND_API_KEY: 're_test', RESEND_FROM: 'sender@example.com' }));
});

test('price transport forwards Resend outcomes without retrying', async () => {
  const original = ResendAdapter.prototype.send;
  const outcomes: MailOutcome[] = [
    { status: 'accepted' }, { status: 'rejected', responseCode: 550 }, { status: 'uncertain' },
  ];
  let calls = 0;
  ResendAdapter.prototype.send = async () => outcomes[calls++];
  try {
    const transport = groupedPriceTransport({
      SUBSCRIPTION_PRICE_NOTIFICATIONS_ENABLED: 'true',
      RESEND_API_KEY: 're_test', RESEND_FROM: 'sender@example.com',
    })!;
    const message = { to: 'recipient@example.com', subject: 'Test', text: 'Test' };
    assert.equal(await transport.send(message), 'accepted');
    assert.equal(await transport.send(message), 'rejected');
    assert.equal(await transport.send(message), 'uncertain');
    assert.equal(calls, 3);
  } finally {
    ResendAdapter.prototype.send = original;
  }
});

test('HTTP eligibility is no-store and creation stays unavailable without exposing tokens', async () => {
  let unavailable = false;
  const service = new SubscriptionsService();
  const pool = (service as unknown as { pool: { query: () => Promise<unknown> } }).pool;
  pool.query = async () => {
    if (unavailable) throw new Error('database failure');
    return { rows: [{ provinceId: '01', province: 'Example', sourceDate: new Date().toISOString().slice(0, 10), observationCount: 2 }] };
  };
  @Module({ controllers: [SubscriptionsController], providers: [{ provide: SubscriptionsService, useValue: {
    eligibleProvinces: service.eligibleProvinces.bind(service),
    create: service.create.bind(service),
  } }] })
  class TestModule {}
  const app = await NestFactory.create(TestModule, { logger: false });
  try {
    await app.listen(0, '127.0.0.1');
    const url = await app.getUrl();
    const get = await fetch(`${url}/subscriptions/eligible-provinces`);
    assert.equal(get.status, 200);
    assert.equal(get.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await get.json(), { provinces: [{ provinceId: '01', province: 'Example', sourceDate: new Date().toISOString().slice(0, 10), observationCount: 2 }] });
    const post = await fetch(`${url}/subscriptions`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'test@example.com', national: { mode: 'periodic', frequency: 'daily' }, provincial: null }),
    });
    assert.equal(post.status, 503);
    assert.equal(post.headers.get('cache-control'), 'no-store');
    assert.doesNotMatch(await post.text(), /token|test@example/);
    unavailable = true;
    const failed = await fetch(`${url}/subscriptions/eligible-provinces`);
    assert.equal(failed.status, 503);
    assert.equal(failed.headers.get('cache-control'), 'no-store');
  } finally {
    await app.close();
    await service.onModuleDestroy();
  }
});
