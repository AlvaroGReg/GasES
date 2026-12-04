import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { Pool, PoolClient } from 'pg';
import {
  ConfirmationMail, ConfirmationReservation, ConfirmationTokens, hashSubscriptionToken,
  PostgresConfirmationReservation,
} from './confirmation-mail';
import { SubscriptionConfigurationInput } from './configuration-repository';

const configuration: SubscriptionConfigurationInput = {
  email: ' User+tag@Example.com ', national: { mode: 'periodic', frequency: 'daily' }, provincial: null,
};

test('sends independent secure fragment tokens while reserving only hashes', async () => {
  let stored: ConfirmationTokens | undefined;
  let text = '';
  const reservation: ConfirmationReservation = {
    async reserveAndSend(input, tokens, send) {
      assert.equal(input.email, 'user+tag@example.com');
      stored = tokens;
      await send();
    },
  };
  const mail = new ConfirmationMail(reservation, {
    async send(message) { text = message.text; return 'accepted'; },
  }, 'https://example.com/app/', () => new Date('2026-11-30T00:00:00Z'));
  await mail.submit(configuration);
  const urls = text.match(/https:\/\/\S+/g)!;
  assert.equal(urls.length, 2);
  const [confirmation, cancellation] = urls.map((value) => {
    const url = new URL(value);
    assert.equal(url.search, '');
    const match = /^#\/(?:confirmar|cancelar)#token=([A-Za-z0-9_-]+)$/.exec(url.hash);
    assert.ok(match);
    assert.equal(match[1].length, 43);
    return match[1];
  });
  assert.notEqual(confirmation, cancellation);
  assert.equal(stored!.confirmationTokenHash, hashSubscriptionToken(confirmation));
  assert.equal(stored!.cancellationTokenHash, hashSubscriptionToken(cancellation));
  assert.equal(stored!.confirmationExpiresAt.toISOString(), '2026-12-01T00:00:00.000Z');
  assert.ok(!JSON.stringify(stored).includes(confirmation));
  assert.ok(!JSON.stringify(stored).includes(cancellation));
});

test('rejects unsafe frontend bases', () => {
  const reservation = {} as ConfirmationReservation;
  const transport = { async send() { return 'accepted' as const; } };
  for (const base of ['http://example.com/', 'https://user:pass@example.com/', 'https://example.com/?a=b', 'https://example.com/#/']) {
    assert.throws(() => new ConfirmationMail(reservation, transport, base));
  }
  assert.doesNotThrow(() => new ConfirmationMail(reservation, transport, 'http://localhost:3000/'));
});

test('commits the durable reservation before sending and records outcomes without retry', async () => {
  for (const desired of ['accepted', 'rejected', 'uncertain', 'throws'] as const) {
    const queries: string[] = [];
    const values: unknown[][] = [];
    const client = {
      async query(sql: string, params: unknown[] = []) {
        queries.push(sql);
        values.push(params);
        return { rowCount: sql.includes('UPDATE subscription_mail_attempts') ? 1 : 0, rows: [{ unlocked: true }] };
      },
      on() {},
      removeListener() {},
      release() {},
    };
    const pool = { async connect() { return client; } } as unknown as Pool;
    const repository = new PostgresConfirmationReservation(pool, async (_client, input) => {
      assert.equal(input.email, 'user+tag@example.com');
      return true;
    });
    let sends = 0;
    await repository.reserveAndSend(configuration, {} as ConfirmationTokens, async () => {
      sends++;
      assert.ok(queries.some((sql) => sql === 'COMMIT'));
      if (desired === 'throws') throw new Error('sensitive transport details');
      return desired;
    });
    assert.equal(sends, 1);
    const index = queries.findIndex((sql) => sql.includes('UPDATE subscription_mail_attempts'));
    assert.equal(values[index][1], desired === 'throws' ? 'uncertain' : desired);
    assert.ok(queries.at(-1)!.includes('pg_advisory_unlock'));
  }
});

test('blocked and active addresses do not alter pending state or send', async () => {
  for (const blocked of [true, false]) {
    let prepared = 0;
    let sent = 0;
    const client = {
      async query(sql: string) { return { rowCount: sql.startsWith('SELECT 1 FROM subscription_mail_attempts') && blocked ? 1 : 0, rows: [{ unlocked: true }] }; },
      on() {},
      removeListener() {},
      release() {},
    };
    const repo = new PostgresConfirmationReservation(
      { async connect() { return client; } } as unknown as Pool,
      async (_client: PoolClient) => { prepared++; return false; },
    );
    await repo.reserveAndSend(configuration, {} as ConfirmationTokens, async () => { sent++; return 'accepted'; });
    assert.equal(prepared, blocked ? 0 : 1);
    assert.equal(sent, 0);
  }
});
