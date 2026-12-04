import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { SubscriptionsController, SubscriptionsService, validateSubscription } from './subscriptions';

test('validates and normalizes subscription data without rounding the target', () => {
  assert.deepEqual(validateSubscription({
    email: ' Alice@Example.COM ', provinceId: '28', targetPrice: '0.9999',
  }), { email: 'alice@example.com', provinceId: '28', targetPrice: '0.9999' });
  for (const input of [
    { email: 'a@example.com\r\nBcc:x@y.com', provinceId: '28', targetPrice: '1' },
    { email: 'a@example.com', provinceId: '028', targetPrice: '1' },
    { email: 'a@example.com', provinceId: '53', targetPrice: '1' },
    { email: 'a@example.com', provinceId: '28', targetPrice: '0' },
    { email: 'a@example.com', provinceId: '28', targetPrice: '1.00001' },
    { email: 'a@example.com', provinceId: '28', targetPrice: 1 },
    { email: 'a@example.com', provinceId: '28', targetPrice: '1', active: true },
  ]) assert.throws(() => validateSubscription(input));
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

test('creation is gated and cancellation uses a hashed bearer token', async () => {
  const previous = process.env.SUBSCRIPTIONS_ENABLED;
  const service = new SubscriptionsService();
  const calls: { sql: string; values: unknown[] }[] = [];
  const pool = (service as unknown as { pool: {
    query: (sql: string, values: unknown[]) => Promise<unknown>;
    connect: () => Promise<unknown>;
  } }).pool;
  pool.query = async (sql, values) => { calls.push({ sql, values }); return { rows: [] }; };
  let releases = 0;
  pool.connect = async () => ({
    async query(sql: string, values: unknown[] = []) {
      calls.push({ sql, values });
      if (sql.includes('pg_try_advisory_xact_lock')) return { rows: [{ locked: true }] };
      if (sql.includes('SELECT EXISTS')) return { rows: [{ pending: false }] };
      return { rows: [] };
    },
    release() { releases++; },
  });
  try {
    delete process.env.SUBSCRIPTIONS_ENABLED;
    await assert.rejects(service.create({}, '127.0.0.1'));
    assert.equal(calls.length, 0);
    process.env.SUBSCRIPTIONS_ENABLED = 'true';
    await assert.rejects(service.create({
      email: 'A@example.com', national: { mode: 'threshold', targetPrice: '1.2345' }, provincial: null,
    }, '127.0.0.1'), /not available/);
    assert.equal(calls.length, 0);
    const cancellationToken = 'a'.repeat(43);
    const hash = createHash('sha256').update(cancellationToken).digest('hex');
    await service.cancel({ cancellationToken });
    await service.cancel({ cancellationToken });
    const updates = calls.filter((call) => call.sql.includes('UPDATE subscriptions'));
    assert.equal(updates.length, 2);
    for (const update of updates) {
      assert.deepEqual(update.values, [hash]);
      assert.match(update.sql, /cancelled_at IS NULL/);
    }
    assert.equal(calls.filter((call) => call.sql === 'BEGIN').length, 2);
    assert.equal(calls.filter((call) => call.sql.includes('pg_try_advisory_xact_lock')).length, 2);
    assert.equal(calls.filter((call) => call.sql.includes('SELECT EXISTS')).length, 2);
    assert.equal(calls.filter((call) => call.sql === 'COMMIT').length, 2);
    assert.equal(releases, 2);
    await assert.rejects(service.cancel({ cancellationToken: 'invalid' }));
  } finally {
    if (previous === undefined) delete process.env.SUBSCRIPTIONS_ENABLED;
    else process.env.SUBSCRIPTIONS_ENABLED = previous;
    await service.onModuleDestroy();
  }
});
