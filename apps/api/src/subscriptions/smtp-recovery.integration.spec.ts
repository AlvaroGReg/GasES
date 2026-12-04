import { strict as assert } from 'node:assert';
import { randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { Pool } from 'pg';
import { ensureDatabaseSchema } from '@gases/database';
import { DISPATCH_ATTEMPTS_SCHEMA } from '../alert-dispatch/consumer.module';
import { IonosSmtpAdapter } from '../smtp/ionos-smtp';
import { migrateConfirmationAttempts, PostgresConfirmationReservation } from './confirmation-mail';
import { CancellationUnavailableError, SubscriptionConfigurationRepository } from './configuration-repository';
import { PostgresGroupedStore } from './grouped-store';
import { migrateSubscriptions } from './migration';
import { migratePeriodicStore, PostgresPeriodicStore } from './periodic-store';

test('SMTP interruptions and malformed responses are uncertain, but definite rejection is classified', async () => {
  const message = { to: 'user@example.com', subject: 'test', text: 'test' };
  for (const sendMail of [
    async () => { throw new Error('connection lost after DATA'); },
    async () => ({ accepted: ['user@example.com'], rejected: [], response: 'unknown' }),
  ]) {
    const adapter = new IonosSmtpAdapter('sender@example.com', { sendMail });
    assert.deepEqual(await adapter.send(message), { status: 'uncertain' });
  }
  const adapter = new IonosSmtpAdapter('sender@example.com', {
    async sendMail() { throw { responseCode: 550, response: '550 denied', command: 'RCPT TO' }; },
  });
  assert.deepEqual(await adapter.send(message), { status: 'rejected', responseCode: 550 });
});

test('terminated sender connection leaves a durable barrier during and after blocked SMTP', {
  skip: !process.env.TEST_DATABASE_URL,
}, async () => {
  const schema = `termination_test_${randomBytes(12).toString('hex')}`;
  const admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  let pool: Pool | undefined;
  let finishSend: (() => void) | undefined;
  let running: Promise<unknown> | undefined;
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path=${schema}` });
    await ensureDatabaseSchema(pool);
    await migrateSubscriptions(pool);
    await migrateConfirmationAttempts(pool);
    await pool.query(DISPATCH_ATTEMPTS_SCHEMA);
    await migratePeriodicStore(pool);
    const row = await pool.query<{ id: string }>(`INSERT INTO subscription_configurations
      (email, status, confirmed_at, national) VALUES
      ('terminate@example.com', 'active', '2026-01-01T10:00:00Z', '{"mode":"periodic","frequency":"daily"}')
      RETURNING id::text`);
    const config = { id: row.rows[0].id, email: 'terminate@example.com' };
    const cancellationHash = 'a'.repeat(64);
    await pool.query('INSERT INTO subscription_cancellation_tokens (configuration_id, token_hash) VALUES ($1, $2)',
      [config.id, cancellationHash]);
    const senderClient = await pool.connect();
    const pid = (await senderClient.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    const lost = new Promise<void>(resolve => senderClient.once('error', () => resolve()));
    const senderPool = { connect: async () => senderClient } as unknown as Pool;
    let entered!: () => void;
    const sending = new Promise<void>(resolve => { entered = resolve; });
    const blocked = new Promise<void>(resolve => { finishSend = resolve; });
    const period = [{ scope: 'national' as const, frequency: 'daily' as const, period: '2026-01-09' }];
    const now = new Date('2026-01-09T00:00:00Z');
    running = new PostgresGroupedStore(senderPool).reserveAndSend(config, [], period, now, async () => {
      entered();
      await blocked;
      return 'accepted';
    });
    // Attach a handler immediately; the sender is expected to reject once SMTP finishes.
    const result = running.then(() => 'resolved', () => 'rejected');
    await sending;
    assert.equal((await admin.query<{ terminated: boolean }>('SELECT pg_terminate_backend($1) AS terminated', [pid])).rows[0].terminated, true);
    await lost;
    assert.deepEqual((await pool.query('SELECT outcome FROM subscription_mail_attempts')).rows, [{ outcome: 'reserved' }]);
    await assert.rejects(new SubscriptionConfigurationRepository(pool).cancel(cancellationHash), CancellationUnavailableError);
    let competingSends = 0;
    assert.deepEqual(await new PostgresGroupedStore(pool).reserveAndSend(config, [], period, now, async () => {
      competingSends++;
      return 'accepted';
    }), { status: 'skipped', reason: 'blocked' });
    assert.equal(competingSends, 0);
    finishSend!();
    assert.equal(await result, 'rejected');
    assert.deepEqual((await pool.query('SELECT outcome, resolved_at FROM subscription_mail_attempts')).rows,
      [{ outcome: 'reserved', resolved_at: null }]);
    await assert.rejects(new SubscriptionConfigurationRepository(pool).cancel(cancellationHash), CancellationUnavailableError);
  } finally {
    finishSend?.();
    await running?.catch(() => {});
    await pool?.end();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
  }
});

class LostConnectionClient extends EventEmitter {
  outcomeUpdates = 0;
  destroyed = false;
  async query(sql: string) {
    if (sql.includes('UPDATE subscription_mail_attempts')) this.outcomeUpdates++;
    if (sql.includes('SELECT 1 FROM subscription_mail_attempts')) return { rowCount: 0, rows: [] };
    if (sql.includes('SELECT national, provincial')) return {
      rowCount: 1, rows: [{ national: { mode: 'periodic', frequency: 'daily' }, provincial: null,
        confirmed_at: new Date('2026-01-01T10:00:00Z') }],
    };
    if (sql.includes('pg_advisory_unlock')) return { rowCount: 1, rows: [{ unlocked: true }] };
    return { rowCount: 1, rows: [] };
  }
  release(destroy?: boolean) { this.destroyed = destroy === true; }
}

for (const kind of ['confirmation', 'periodic', 'grouped'] as const) {
  test(`${kind} leaves the attempt unresolved if its lock connection emits an error during SMTP`, async () => {
    const client = new LostConnectionClient();
    // Prevent an unhandled EventEmitter error from terminating the test process.
    client.on('error', () => {});
    const pool = { connect: async () => client } as unknown as Pool;
    let listenersDuringSend = 0;
    const send = async () => {
      listenersDuringSend = client.listenerCount('error');
      client.emit('error', new Error('connection lost'));
      return 'accepted' as const;
    };
    const config = { id: '1', email: 'user@example.com' };
    const period = [{ scope: 'national' as const, frequency: 'daily' as const, period: '2026-01-09' }];
    const operation = kind === 'confirmation'
      ? new PostgresConfirmationReservation(pool, async () => true).reserveAndSend(
        { email: config.email, national: { mode: 'periodic', frequency: 'daily' }, provincial: null },
        { confirmationTokenHash: 'hash', cancellationTokenHash: 'hash', confirmationExpiresAt: new Date() }, send)
      : kind === 'periodic'
        ? new PostgresPeriodicStore(pool).reserveAndSend(config, period, send)
        : new PostgresGroupedStore(pool).reserveAndSend(config, [], period, new Date('2026-01-09T00:00:00Z'), send);
    await assert.rejects(operation);
    assert.ok(listenersDuringSend > 1, 'store must monitor the connection during SMTP');
    assert.equal(client.outcomeUpdates, 0, 'lost lock must leave the durable reservation unresolved');
    assert.equal(client.destroyed, true, 'lost connection must not return to the pool');
  });
}

test('grouped attempts survive restart: rejected periods are not retried and unresolved sends block later periods', {
  skip: !process.env.TEST_DATABASE_URL,
}, async () => {
  const schema = `recovery_test_${randomBytes(12).toString('hex')}`;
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
    const row = await pool.query<{ id: string }>(`INSERT INTO subscription_configurations
      (email, status, confirmed_at, national) VALUES
      ('recovery@example.com', 'active', '2026-01-01T10:00:00Z', '{"mode":"periodic","frequency":"daily"}')
      RETURNING id::text`);
    const config = { id: row.rows[0].id, email: 'recovery@example.com' };
    const period = (date: string) => [{ scope: 'national' as const, frequency: 'daily' as const, period: date }];
    let sends = 0;
    const send = async () => { sends++; return 'rejected' as const; };
    assert.equal((await new PostgresGroupedStore(pool).reserveAndSend(
      config, [], period('2026-01-09'), new Date('2026-01-09T00:00:00Z'), send,
    )).status, 'attempted');
    assert.deepEqual(await new PostgresGroupedStore(pool).reserveAndSend(
      config, [], period('2026-01-09'), new Date('2026-01-09T00:01:00Z'), send,
    ), { status: 'skipped', reason: 'not-due' });
    assert.equal((await new PostgresGroupedStore(pool).reserveAndSend(
      config, [], period('2026-01-10'), new Date('2026-01-10T00:00:00Z'), send,
    )).status, 'attempted');
    assert.equal(sends, 2);
    assert.deepEqual((await pool.query('SELECT outcome FROM subscription_mail_attempts ORDER BY created_at')).rows,
      [{ outcome: 'rejected' }, { outcome: 'rejected' }]);

    // A committed reservation left by an interrupted process must block new mail.
    await pool.query("INSERT INTO subscription_mail_attempts (id, email, kind, outcome) VALUES ($1, $2, 'price', 'reserved')",
      [randomUUID(), config.email]);
    assert.deepEqual(await new PostgresGroupedStore(pool).reserveAndSend(
      config, [], period('2026-01-11'), new Date('2026-01-11T00:00:00Z'), send,
    ), { status: 'skipped', reason: 'blocked' });
    await pool.query("UPDATE subscription_mail_attempts SET outcome = 'uncertain' WHERE outcome = 'reserved'");
    assert.deepEqual(await new PostgresGroupedStore(pool).reserveAndSend(
      config, [], period('2026-01-12'), new Date('2026-01-12T00:00:00Z'), send,
    ), { status: 'skipped', reason: 'blocked' });
    assert.equal(sends, 2);
  } finally {
    await pool?.end();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
  }
});
