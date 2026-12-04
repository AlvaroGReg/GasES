import { strict as assert } from 'node:assert';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import { SUBSCRIPTIONS_SCHEMA } from '../subscriptions';
import { CancellationUnavailableError, preparePendingForMail, SubscriptionConfigurationRepository } from './configuration-repository';
import { migrateSubscriptions } from './migration';

test('versioned subscription migration and concurrent pending replacement', {
  skip: !process.env.TEST_DATABASE_URL,
}, async () => {
  const schema = `subscription_config_test_${randomBytes(12).toString('hex')}`;
  const admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  let pool: Pool | undefined;
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path=${schema}` });
    await pool.query(SUBSCRIPTIONS_SCHEMA);
    await pool.query(`CREATE TABLE alert_dispatch_attempts (id integer PRIMARY KEY, detail text);
      INSERT INTO subscriptions (email, province_id, target_price, cancellation_token_hash)
      VALUES ('legacy@example.com', '1', 1.2, 'legacy-hash');
      INSERT INTO alert_dispatch_attempts VALUES (1, 'preserved')`);
    await Promise.all(Array.from({ length: 4 }, () => migrateSubscriptions(pool!)));
    await migrateSubscriptions(pool);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM subscription_schema_versions')).rows[0].n, 2);
    assert.equal((await pool.query('SELECT cancellation_token_hash FROM subscriptions')).rows[0].cancellation_token_hash, 'legacy-hash');
    assert.equal((await pool.query('SELECT detail FROM alert_dispatch_attempts')).rows[0].detail, 'preserved');
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM subscription_configurations')).rows[0].n, 0);

    const repository = new SubscriptionConfigurationRepository(pool);
    await repository.replacePending({ email: ' USER@example.com ', national: { mode: 'threshold', targetPrice: '1.2500' }, provincial: null });
    await pool.query(`UPDATE subscription_configurations SET confirmation_token_hash = $1,
      confirmation_expires_at = now(), cancellation_token_hash = $1`, ['a'.repeat(64)]);
    await repository.replacePending({ email: 'user@example.com', national: null, provincial: { provinceId: '01', mode: 'periodic', frequency: 'weekly' } });
    let rows = (await pool.query('SELECT * FROM subscription_configurations')).rows;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].email, 'user@example.com');
    assert.equal(rows[0].confirmation_token_hash, null);
    assert.equal(rows[0].confirmation_expires_at, null);
    assert.equal(rows[0].cancellation_token_hash, null);
    assert.deepEqual(rows[0].provincial, { provinceId: '01', mode: 'periodic', frequency: 'weekly' });

    await Promise.all(Array.from({ length: 12 }, (_, i) => repository.replacePending({
      email: 'USER@example.com', national: { mode: 'threshold', targetPrice: `${i + 1}` }, provincial: null,
    })));
    rows = (await pool.query("SELECT * FROM subscription_configurations WHERE status = 'pending'")).rows;
    assert.equal(rows.length, 1);
    await pool.query("UPDATE subscription_configurations SET status = 'active', confirmed_at = now()");
    await repository.replacePending({ email: 'user@example.com', national: null, provincial: { provinceId: '02', mode: 'periodic', frequency: 'daily' } });
    rows = (await pool.query('SELECT * FROM subscription_configurations')).rows;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, 'active');
    assert.equal(rows[0].provincial, null);
    await assert.rejects(pool.query(`INSERT INTO subscription_configurations (email, status, national)
      VALUES ('user@example.com', 'active', '{"mode":"periodic","frequency":"daily"}')`), { code: '23505' });
    await assert.rejects(pool.query(`INSERT INTO subscription_configurations (email, national)
      VALUES ('invalid@example.com', '{"mode":"threshold","targetPrice":"0"}')`), { code: '23514' });
  } finally {
    await pool?.end();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
  }
});

test('token lifecycle serializes replacement, confirmation and cancellation with dispatch', {
  skip: !process.env.TEST_DATABASE_URL,
}, async () => {
  const schema = `subscription_lifecycle_test_${randomBytes(12).toString('hex')}`;
  const admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  let pool: Pool | undefined;
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path=${schema}` });
    await migrateSubscriptions(pool);
    await pool.query(`CREATE TABLE alert_dispatch_attempts (email text NOT NULL, status text NOT NULL);
      CREATE TABLE subscription_mail_attempts (email text NOT NULL, outcome text NOT NULL)`);
    const repository = new SubscriptionConfigurationRepository(pool);
    const config = { email: ' USER@example.com ', national: { mode: 'periodic' as const, frequency: 'daily' as const }, provincial: null };
    const tokens = (confirmation: string, cancellation: string) => ({
      confirmationTokenHash: confirmation.repeat(64), cancellationTokenHash: cancellation.repeat(64),
    });
    await repository.replacePending(config, tokens('a', 'b'));
    await repository.replacePending(config, tokens('c', 'd'));
    assert.equal(await repository.confirm('a'.repeat(64)), false);
    const row = (await pool.query(`SELECT *,
      EXTRACT(EPOCH FROM (confirmation_expires_at - clock_timestamp())) * 1000 AS remaining_ms
      FROM subscription_configurations`)).rows[0];
    assert.equal(row.confirmation_token_hash, 'c'.repeat(64));
    assert.equal(row.cancellation_token_hash, 'd'.repeat(64));
    const lifetime = Number(row.remaining_ms);
    assert.ok(lifetime > 23 * 60 * 60 * 1000 && lifetime <= 24 * 60 * 60 * 1000);
    await pool.query("UPDATE subscription_configurations SET confirmation_expires_at = now() - interval '1 second'");
    assert.equal(await repository.confirm('c'.repeat(64)), false);
    await repository.replacePending(config, tokens('e', 'f'));
    const confirmations = await Promise.all(Array.from({ length: 8 }, () => repository.confirm('e'.repeat(64))));
    assert.equal(confirmations.filter(Boolean).length, 1);
    assert.equal(await repository.replacePending(config, tokens('a', 'b')), false);

    const lockClient = await pool.connect();
    try {
      await lockClient.query("SELECT pg_advisory_lock(hashtextextended('gases.subscription.email:' || $1, 0))", ['user@example.com']);
      await assert.rejects(repository.cancel('f'.repeat(64)), CancellationUnavailableError);
    } finally {
      await lockClient.query("SELECT pg_advisory_unlock(hashtextextended('gases.subscription.email:' || $1, 0))", ['user@example.com']);
      lockClient.release();
    }
    await pool.query("INSERT INTO alert_dispatch_attempts VALUES ('user@example.com', 'reserved')");
    await assert.rejects(repository.cancel('f'.repeat(64)), CancellationUnavailableError);
    await pool.query("UPDATE alert_dispatch_attempts SET status = 'accepted'");
    const cancellations = await Promise.all(Array.from({ length: 8 }, () => repository.cancel('b'.repeat(64)).catch((error) => {
      if (error instanceof CancellationUnavailableError) return false;
      throw error;
    })));
    assert.equal(cancellations.filter(Boolean).length, 1);
    assert.equal(await repository.confirm('e'.repeat(64)), false);
    assert.equal(await repository.cancel('f'.repeat(64)), false);
    assert.equal(await repository.cancel('d'.repeat(64)), false);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM subscription_cancellation_tokens')).rows[0].n, 0);
    assert.equal((await pool.query('SELECT status FROM subscription_configurations')).rows[0].status, 'inactive');
    await repository.replacePending(config, tokens('a', 'b'));
    await pool.query("INSERT INTO subscription_mail_attempts VALUES ('other@example.com', 'reserved')");
    assert.equal(await repository.cancel('b'.repeat(64)), true);
    assert.equal(await repository.confirm('a'.repeat(64)), false);
  } finally {
    await pool?.end();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
  }
});

test('mail preparation retains prior cancellation links across pending replacement', {
  skip: !process.env.TEST_DATABASE_URL,
}, async () => {
  const schema = `subscription_mail_tokens_${randomBytes(12).toString('hex')}`;
  const admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  let pool: Pool | undefined;
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path=${schema}` });
    await migrateSubscriptions(pool);
    await pool.query(`CREATE TABLE alert_dispatch_attempts (email text NOT NULL, status text NOT NULL);
      CREATE TABLE subscription_mail_attempts (email text NOT NULL, outcome text NOT NULL)`);
    const repository = new SubscriptionConfigurationRepository(pool);
    const config = { email: 'mail@example.com', national: { mode: 'periodic' as const, frequency: 'daily' as const }, provincial: null };
    await repository.replacePending(config, { confirmationTokenHash: 'a'.repeat(64), cancellationTokenHash: 'b'.repeat(64) });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('gases.subscription.email:' || $1, 0))", [config.email]);
      await preparePendingForMail(client, config, {
        confirmationTokenHash: 'c'.repeat(64), cancellationTokenHash: 'd'.repeat(64),
        confirmationExpiresAt: new Date(Date.now() + 86400000),
      });
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    assert.equal(await repository.confirm('c'.repeat(64)), true);
    assert.equal(await repository.cancel('b'.repeat(64)), true);
    assert.equal(await repository.cancel('d'.repeat(64)), false);
  } finally {
    await pool?.end();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
  }
});
