import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { SubscriptionsService, validateSubscription } from './subscriptions';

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
    await assert.rejects(service.create({}));
    assert.equal(calls.length, 0);
    process.env.SUBSCRIPTIONS_ENABLED = 'true';
    const { cancellationToken } = await service.create({
      email: 'A@example.com', provinceId: '1', targetPrice: '1.2345',
    });
    assert.match(cancellationToken, /^[A-Za-z0-9_-]{43}$/);
    const hash = createHash('sha256').update(cancellationToken).digest('hex');
    assert.deepEqual(calls[0].values, ['a@example.com', '1', '1.2345', hash]);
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
