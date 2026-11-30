import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { Pool } from 'pg';
import { AlertDispatcher, qualifyingMessages } from './core';
import { DispatchData, NotificationMessage } from './contracts';
import { DispatchStore, PostgresDispatchStore } from './store';
import { SubscriptionsService } from '../subscriptions';

const now = new Date('2026-11-30T12:00:00Z');
const price = { price: 1, sourceDate: '29/11/2026', retrievedAt: now.toISOString() };
const subscriptions = [
  { id: '1', email: 'a@example.com', provinceId: '1', targetPrice: 1.1 },
  { id: '2', email: 'a@example.com', provinceId: '2', targetPrice: 1.2 },
];

test('groups qualifying subscriptions and does not trigger on retained provincial data', () => {
  const references = { national: price, provinces: { '1': price, '2': price }, nationalUpdated: true, updatedProvinceIds: [] };
  assert.equal(qualifyingMessages(subscriptions, references)[0].alerts.length, 2);
  assert.equal(qualifyingMessages(subscriptions, { ...references, nationalUpdated: false }).length, 0);
  assert.equal(qualifyingMessages(subscriptions, { ...references, nationalUpdated: false, updatedProvinceIds: ['1'] })[0].alerts.length, 1);
});

test('disabled by default and uncertain SMTP is not retried on recovery', async () => {
  let pending = true;
  let attempt = false;
  let sends = 0;
  const store: DispatchStore = {
    async withExclusiveLock(work) { await work(); return true; },
    async nextEvent() { return pending ? { snapshotId: '1' } : null; },
    async reserve(_id: string, _message: NotificationMessage) {
      if (attempt) return null;
      attempt = true;
      return '1';
    },
    async finishAttempt(_id, outcome) { assert.equal(outcome, 'uncertain'); },
    async finishEvent() { pending = false; },
  };
  const data: DispatchData = {
    async eligibleSubscriptions() { return subscriptions; },
    async references() { return { national: price, provinces: {}, nationalUpdated: true, updatedProvinceIds: [] }; },
    async validatedSourceInstant() { return now; },
  };
  const mail = { async send(): Promise<never> { sends++; throw new Error('connection lost'); } };
  await new AlertDispatcher(store, data, mail).run();
  assert.equal(sends, 0);
  const dispatcher = new AlertDispatcher(store, data, mail, { enabled: true, verifiedSourceTimeZone: 'Europe/Madrid' }, () => now);
  await dispatcher.run();
  pending = true; // Simulate recovery after an event completion write was lost.
  await dispatcher.run();
  assert.equal(sends, 1);
});

test('future and stale source dates do not evaluate subscriptions', async () => {
  for (const offset of [1, -48 * 60 * 60 * 1000 - 1]) {
    let pending = true;
    const store: DispatchStore = {
      async withExclusiveLock(work) { await work(); return true; },
      async nextEvent() { return pending ? { snapshotId: '1' } : null; },
      async reserve() { throw new Error('unexpected'); },
      async finishAttempt() { throw new Error('unexpected'); },
      async finishEvent(_id, status) { assert.equal(status, 'expired'); pending = false; },
    };
    const data: DispatchData = {
      async eligibleSubscriptions() { throw new Error('unexpected'); },
      async references() { throw new Error('unexpected'); },
      async validatedSourceInstant() { return new Date(now.getTime() + offset); },
    };
    await new AlertDispatcher(store, data, { async send() { throw new Error('unexpected'); } },
      { enabled: true, verifiedSourceTimeZone: 'Europe/Madrid' }, () => now).run();
  }
});

test('does not send remaining messages when their source expires during dispatch', async () => {
  let pending = true;
  let sent = 0;
  let ticks = 0;
  const store: DispatchStore = {
    async withExclusiveLock(work) { await work(); return true; },
    async nextEvent() { return pending ? { snapshotId: '1' } : null; },
    async reserve() { return '1'; },
    async finishAttempt() {},
    async finishEvent(_id, status) { assert.equal(status, 'expired'); pending = false; },
  };
  const data: DispatchData = {
    async eligibleSubscriptions() { return [subscriptions[0], { ...subscriptions[1], email: 'b@example.com' }]; },
    async references() { return { national: price, provinces: {}, nationalUpdated: true, updatedProvinceIds: [] }; },
    async validatedSourceInstant() { return now; },
  };
  const clock = () => new Date(now.getTime() + (++ticks >= 5 ? 48 * 60 * 60 * 1000 + 1 : 0));
  await new AlertDispatcher(store, data, { async send() { sent++; return 'accepted'; } },
    { enabled: true, verifiedSourceTimeZone: 'UTC' }, clock).run();
  assert.equal(sent, 1);
});

test('lost lock connection fails closed and destroys the client', async () => {
  const client = new EventEmitter() as EventEmitter & {
    query: (sql: string) => Promise<{ rows: object[] }>;
    release: (destroy: boolean) => void;
  };
  let destroyed = false;
  client.query = async () => ({ rows: [{ locked: true }] });
  client.release = (destroy) => { destroyed = destroy; };
  const store = new PostgresDispatchStore({ connect: async () => client } as unknown as Pool);
  await assert.rejects(store.withExclusiveLock(async () => {
    client.emit('error', new Error('disconnected during SMTP'));
    await assert.rejects(store.nextEvent(), /live exclusive lock/);
  }), /connection was lost/);
  assert.equal(destroyed, true);
});

test('one store instance cannot acquire twice while connect is pending', async () => {
  let resolveConnect!: (value: never) => void;
  const connect = new Promise<never>((resolve) => { resolveConnect = resolve; });
  const store = new PostgresDispatchStore({ connect: () => connect } as unknown as Pool);
  const first = store.withExclusiveLock(async () => {});
  assert.equal(await store.withExclusiveLock(async () => {}), false);
  const client = new EventEmitter() as EventEmitter & {
    query: () => Promise<{ rows: { locked: boolean }[] }>;
    release: () => void;
  };
  client.query = async () => ({ rows: [{ locked: false }] });
  client.release = () => {};
  resolveConnect(client as never);
  assert.equal(await first, false);
});

test('cancellation fails closed when dispatch is locked or a reservation survives it', async () => {
  for (const [locked, pending] of [[false, false], [true, true], [true, false]]) {
    const service = new SubscriptionsService();
    const queries: string[] = [];
    const client = {
      async query(sql: string) {
        queries.push(sql);
        if (sql.includes('pg_try_advisory_xact_lock')) return { rows: [{ locked }] };
        if (sql.includes('SELECT EXISTS')) return { rows: [{ pending }] };
        return { rows: [] };
      },
      release() {},
    };
    const pool = (service as unknown as { pool: { connect: () => Promise<typeof client> } }).pool;
    pool.connect = async () => client;
    const cancel = service.cancel({ cancellationToken: 'a'.repeat(43) });
    if (!locked || pending) {
      await assert.rejects(cancel, /temporarily unavailable/);
      assert.equal(queries.some((sql) => sql.includes('UPDATE subscriptions')), false);
      assert.equal(queries.at(-1), 'ROLLBACK');
    } else {
      await cancel;
      assert.equal(queries.some((sql) => sql.includes('UPDATE subscriptions')), true);
      assert.equal(queries.at(-1), 'COMMIT');
    }
    await service.onModuleDestroy();
  }
});
