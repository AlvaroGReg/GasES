import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import {
  checkCreationLimit,
  checkEndpointLimit,
  checkCancellationRequestLimit,
  cancellationRequestRateLimitSchema,
  creationRateLimitSchema,
  endpointRateLimitSchema,
} from './rate-limit';

test('creation limits are shared, atomic, private, and expire', {
  skip: !process.env.TEST_DATABASE_URL,
}, async () => {
  const admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const schema = `rate_limit_test_${randomUUID().replace(/-/g, '')}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({
    connectionString: process.env.TEST_DATABASE_URL,
    options: `-c search_path=${schema}`,
    max: 30,
  });
  try {
    await pool.query(creationRateLimitSchema);
    await pool.query(creationRateLimitSchema);
    await pool.query(endpointRateLimitSchema);

    const emailResults = await Promise.all(Array.from({ length: 12 }, (_, i) =>
      checkCreationLimit(pool, `email-test-ip-${i}`, ' Test@Example.com ')));
    assert.equal(emailResults.filter((r) => r.kind === 'allowed').length, 3);
    assert.equal(emailResults.filter((r) => r.kind === 'email-limited').length, 9);

    const ipResults = await Promise.all(Array.from({ length: 20 }, (_, i) =>
      checkCreationLimit(pool, 'shared-ip', `user-${i}@example.com`)));
    assert.equal(ipResults.filter((r) => r.kind === 'allowed').length, 10);
    assert.equal(ipResults.filter((r) => r.kind === 'ip-limited').length, 10);
    for (const result of ipResults) {
      if (result.kind === 'ip-limited') {
        assert.ok(result.retryAfterSeconds >= 1 && result.retryAfterSeconds <= 3600);
      }
    }

    // Both suppressed requests and IP-limited requests count; IP has priority.
    const priority = await checkCreationLimit(pool, 'shared-ip', 'test@example.com');
    assert.equal(priority.kind, 'ip-limited');
    const rows = await pool.query<{ key_hash: string }>(
      'SELECT key_hash FROM subscription_creation_rate_limits',
    );
    assert.ok(rows.rows.every(({ key_hash }) => /^[0-9a-f]{64}$/.test(key_hash)));
    assert.ok(!JSON.stringify(rows.rows).includes('example.com'));
    const totals = await pool.query<{ category: string; throttled: string }>(
      'SELECT category, throttled FROM subscription_rate_limit_totals ORDER BY category',
    );
    assert.deepEqual(totals.rows, [
      { category: 'creation-email', throttled: '9' },
      { category: 'creation-ip', throttled: '11' },
    ]);

    await pool.query(`
      UPDATE subscription_creation_rate_limits
      SET window_started_at = clock_timestamp() - interval '61 minutes'
    `);
    assert.deepEqual(await checkCreationLimit(pool, 'shared-ip', 'test@example.com'), { kind: 'allowed' });
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
});

test('cancellation-request limits are shared and distinguish silent email suppression from IP rejection', {
  skip: !process.env.TEST_DATABASE_URL,
}, async () => {
  const admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const schema = `cancel_request_limit_${randomUUID().replace(/-/g, '')}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path=${schema}`, max: 20 });
  const otherPool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path=${schema}` });
  try {
    await pool.query(cancellationRequestRateLimitSchema);
    await pool.query(endpointRateLimitSchema);
    const perEmail = await Promise.all(Array.from({ length: 8 }, (_, i) =>
      checkCancellationRequestLimit(i % 2 ? pool : otherPool, `email-ip-${i}`, ' User@Example.com ')));
    assert.equal(perEmail.filter((r) => r.kind === 'allowed').length, 3);
    assert.equal(perEmail.filter((r) => r.kind === 'email-limited').length, 5);
    const perIp = await Promise.all(Array.from({ length: 20 }, (_, i) =>
      checkCancellationRequestLimit(i % 2 ? pool : otherPool, 'shared-cancel-ip', `user${i}@example.com`)));
    assert.equal(perIp.filter((r) => r.kind === 'allowed').length, 10);
    assert.equal(perIp.filter((r) => r.kind === 'ip-limited').length, 10);
    const rows = await pool.query<{ key_hash: string }>('SELECT key_hash FROM subscription_cancellation_request_rate_limits');
    assert.ok(rows.rows.every(({ key_hash }) => /^[0-9a-f]{64}$/.test(key_hash)));
    assert.ok(!JSON.stringify(rows.rows).includes('example.com'));
  } finally {
    await otherPool.end();
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
});

test('endpoint limits are shared, atomic, private, independent, and expire', {
  skip: !process.env.TEST_DATABASE_URL,
}, async () => {
  const admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const schema = `rate_limit_test_${randomUUID().replace(/-/g, '')}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({
    connectionString: process.env.TEST_DATABASE_URL,
    options: `-c search_path=${schema}`,
    max: 30,
  });
  const otherPool = new Pool({
    connectionString: process.env.TEST_DATABASE_URL,
    options: `-c search_path=${schema}`,
  });
  try {
    await pool.query(endpointRateLimitSchema);
    await pool.query(endpointRateLimitSchema);
    const results = await Promise.all(Array.from({ length: 40 }, (_, i) =>
      checkEndpointLimit(i % 2 ? pool : otherPool, 'confirm', '192.0.2.123')));
    assert.equal(results.filter((r) => r.kind === 'allowed').length, 20);
    assert.equal(results.filter((r) => r.kind === 'ip-limited').length, 20);
    for (const result of results) {
      if (result.kind === 'ip-limited') {
        assert.ok(result.retryAfterSeconds >= 1 && result.retryAfterSeconds <= 3600);
      }
    }
    assert.deepEqual(await checkEndpointLimit(pool, 'cancel', '192.0.2.123'), { kind: 'allowed' });
    assert.deepEqual(await checkEndpointLimit(pool, 'confirm', '192.0.2.124'), { kind: 'allowed' });
    const rows = await pool.query<{ key_hash: string; attempts: number }>(
      'SELECT key_hash, attempts FROM subscription_endpoint_rate_limits',
    );
    assert.equal(rows.rows.length, 3);
    assert.ok(rows.rows.every(({ key_hash }) => /^[0-9a-f]{64}$/.test(key_hash)));
    assert.ok(!JSON.stringify(rows.rows).includes('192.0.2.'));
    assert.ok(rows.rows.some(({ attempts }) => attempts === 40));
    await pool.query(`
      UPDATE subscription_endpoint_rate_limits
      SET window_started_at = clock_timestamp() - interval '61 minutes'
    `);
    assert.deepEqual(await checkEndpointLimit(pool, 'confirm', '192.0.2.123'), { kind: 'allowed' });
  } finally {
    await otherPool.end();
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
});

test('endpoint limiter propagates unavailable shared state', async () => {
  const pool = new Pool({ connectionString: 'postgres://localhost:1/unavailable', connectionTimeoutMillis: 1000 });
  try {
    await assert.rejects(checkEndpointLimit(pool, 'confirm', '192.0.2.123'));
  } finally {
    await pool.end();
  }
});
