import { strict as assert } from 'node:assert';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import { ensureDatabaseSchema } from '@gases/database';
import { DISPATCH_ATTEMPTS_SCHEMA } from '../alert-dispatch/consumer.module';
import { migrateSubscriptions } from './migration';
import { migrateConfirmationAttempts } from './confirmation-mail';
import { migratePeriodicStore, PostgresPeriodicStore } from './periodic-store';
import { PeriodicScheduler } from './periodic-scheduler';

test('period reservations survive concurrent schedulers, rejection, recovery and uncertainty', {
  skip: !process.env.TEST_DATABASE_URL,
}, async () => {
  const schema = `periodic_test_${randomBytes(12).toString('hex')}`;
  const admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  let pool: Pool | undefined;
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path=${schema}` });
    await ensureDatabaseSchema(pool);
    await migrateSubscriptions(pool);
    await migrateConfirmationAttempts(pool);
    await pool.query(DISPATCH_ATTEMPTS_SCHEMA);
    await migratePeriodicStore(pool);
    const result = await pool.query<{ id: string }>(`
      INSERT INTO subscription_configurations (email, status, confirmed_at, national, provincial)
      VALUES ('periodic@example.com', 'active', '2026-01-01T10:00:00Z',
        '{"mode":"periodic","frequency":"daily"}',
        '{"provinceId":"01","mode":"periodic","frequency":"weekly"}')
      RETURNING id::text`);
    const config = { id: result.rows[0].id, email: 'periodic@example.com' };
    const store = new PostgresPeriodicStore(pool);
    const periods = [
      { scope: 'national' as const, frequency: 'daily' as const, period: '2026-01-09' },
      { scope: 'provincial' as const, frequency: 'weekly' as const, period: '2026-01-09' },
    ];
    let sends = 0;
    let entered!: () => void;
    let release!: () => void;
    const sending = new Promise<void>(resolve => { entered = resolve; });
    const wait = new Promise<void>(resolve => { release = resolve; });
    const first = store.reserveAndSend(config, periods, async ({ scopes }) => {
      sends++;
      assert.deepEqual(scopes, ['national', 'provincial']);
      entered();
      await wait;
      return 'rejected';
    });
    await sending;
    const concurrent = new PostgresPeriodicStore(pool).reserveAndSend(config, periods, async () => {
      sends++;
      return 'accepted';
    });
    release();
    assert.deepEqual(await first, { status: 'attempted', outcome: 'rejected', scopes: ['national', 'provincial'] });
    assert.deepEqual(await concurrent, { status: 'skipped', reason: 'not-due' });
    assert.equal(sends, 1);

    // Recreating the store models a process restart; an old period remains handled.
    const recovered = new PostgresPeriodicStore(pool);
    assert.deepEqual(await recovered.reserveAndSend(config, periods, async () => {
      sends++;
      return 'accepted';
    }), { status: 'skipped', reason: 'not-due' });
    const catchup = [{ scope: 'national' as const, frequency: 'daily' as const, period: '2026-01-20' }];
    assert.deepEqual(await recovered.reserveAndSend(config, catchup, async () => {
      sends++;
      throw new Error('SMTP connection lost');
    }), { status: 'attempted', outcome: 'uncertain', scopes: ['national'] });
    assert.deepEqual(await recovered.reserveAndSend(config, [
      { ...catchup[0], period: '2026-01-21' },
    ], async () => {
      sends++;
      return 'accepted';
    }), { status: 'skipped', reason: 'blocked' });
    assert.equal(sends, 2);
  } finally {
    await pool?.end();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
  }
});

test('scheduler instances group due scopes and recover without replaying missed periods', {
  skip: !process.env.TEST_DATABASE_URL,
}, async () => {
  const schema = `periodic_test_${randomBytes(12).toString('hex')}`;
  const admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  let pool: Pool | undefined;
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path=${schema}` });
    await ensureDatabaseSchema(pool);
    await migrateSubscriptions(pool);
    await migrateConfirmationAttempts(pool);
    await pool.query(DISPATCH_ATTEMPTS_SCHEMA);
    await migratePeriodicStore(pool);
    await pool.query(`
      INSERT INTO subscription_configurations (email, status, confirmed_at, national, provincial)
      VALUES ('scheduler@example.com', 'active', '2026-01-01T10:00:00Z',
        '{"mode":"periodic","frequency":"daily"}',
        '{"provinceId":"01","mode":"periodic","frequency":"weekly"}')`);
    let now = new Date('2026-01-09T00:00:00Z');
    const messages: string[] = [];
    let entered!: () => void;
    let release!: () => void;
    const sending = new Promise<void>(resolve => { entered = resolve; });
    const wait = new Promise<void>(resolve => { release = resolve; });
    const transport = { async send(message: { text: string }): Promise<'accepted' | 'rejected' | 'uncertain'> {
      messages.push(message.text);
      if (messages.length === 1) {
        entered();
        await wait;
        return 'rejected';
      }
      return messages.length === 2 ? 'accepted' : 'uncertain';
    } };
    const references = { async latest() { return { national: null, provinces: [] }; } };
    const scheduler = () => new PeriodicScheduler(new PostgresPeriodicStore(pool!), references, transport,
      'https://example.com', () => now);
    const running = scheduler().run();
    await sending;
    try {
      await scheduler().run();
      assert.equal(messages.length, 1);
    } finally {
      release();
      await running;
    }
    assert.match(messages[0], /nacional y provincial/);
    assert.match(messages[0], /no disponible/);
    await scheduler().run();
    assert.equal(messages.length, 1); // Rejected periods are not retried after restart.

    now = new Date('2026-01-27T12:00:00Z');
    await scheduler().run();
    assert.equal(messages.length, 2); // One catch-up message, not a backlog.
    assert.match(messages[1], /nacional y provincial/);
    const periods = await pool.query<{ scope: string; period: string }>(
      `SELECT scope, to_char(last_attempted_period, 'YYYY-MM-DD') AS period
       FROM subscription_periodic_periods ORDER BY scope`);
    assert.deepEqual(periods.rows, [
      { scope: 'national', period: '2026-01-27' },
      { scope: 'provincial', period: '2026-01-23' },
    ]);
    await scheduler().run();
    assert.equal(messages.length, 2);
    now = new Date('2026-01-28T00:00:00Z');
    await scheduler().run();
    now = new Date('2026-01-30T00:00:00Z');
    await scheduler().run();
    assert.equal(messages.length, 3); // Uncertain outcome blocks later periods.
  } finally {
    await pool?.end();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
  }
});
