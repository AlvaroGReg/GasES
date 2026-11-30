import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { Pool } from 'pg';
import { AlertDispatcher, qualifyingMessages } from './core';
import { DispatchData, DispatchEvent, Subscription } from './contracts';
import { DispatchStore, PostgresDispatchStore } from './store';

const now = new Date('2026-11-30T12:00:00Z');
const event: DispatchEvent = { snapshotId: '1', createdAt: now, retrievedAt: now };
const price = { price: 1.2345, sourceDate: '29/11/2026 12:00:00', retrievedAt: now.toISOString() };
const subscription: Subscription = {
  id: '1', email: 'a@example.com', confirmedAt: new Date('2026-11-29T00:00:00Z'),
  national: { mode: 'threshold', targetPrice: '1.2345' },
  provincial: { provinceId: '01', mode: 'threshold', targetPrice: '1.2344' },
};
const refs = { national: price, provinces: { '01': price }, nationalUpdated: true, updatedProvinceIds: ['01'] };

test('evaluates thresholds independently at backend precision, grouping reasons and retaining context', () => {
  let result = qualifyingMessages([subscription], refs, event, now);
  assert.equal(result[0].alerts[0].nationalTarget, '1.2345');
  assert.equal(result[0].alerts[0].provincialTarget, null);
  assert.equal(result[0].alerts[0].provincial, price);
  result = qualifyingMessages([{ ...subscription, provincial: { provinceId: '01', mode: 'threshold', targetPrice: '1.2345' } }], refs, event, now);
  assert.equal(result.length, 1);
  assert.equal(result[0].alerts[0].provincialTarget, '1.2345');
  assert.equal(qualifyingMessages([subscription], { ...refs, nationalUpdated: false }, event, now).length, 0);
  assert.equal(qualifyingMessages([subscription], { ...refs, updatedProvinceIds: [] }, event, now).length, 1);
});

test('provincial trigger pauses at 30 days or future and resumes; periodic does not trigger', () => {
  const s: Subscription = { ...subscription, national: { mode: 'periodic', frequency: 'daily' }, provincial: { provinceId: '01', mode: 'threshold', targetPrice: '2' } };
  for (const [date, expected] of [['01/11/2026', 1], ['31/10/2026', 0], ['01/12/2026', 0], ['bad', 0]] as const) {
    assert.equal(qualifyingMessages([s], { ...refs, provinces: { '01': { ...price, sourceDate: date } } }, event, now).length, expected);
  }
  assert.equal(qualifyingMessages([s], { ...refs, updatedProvinceIds: [] }, event, now).length, 0);
});

test('only updates after confirmation can trigger', () => {
  assert.equal(qualifyingMessages([{ ...subscription, confirmedAt: now }], refs, event, now).length, 0);
  assert.equal(qualifyingMessages([subscription], refs, { ...event, retrievedAt: new Date('2026-11-28T00:00:00Z') }, now).length, 0);
});

test('signal creation time governs expiry, including exact boundary and future', async () => {
  for (const [offset, expected] of [[0, 1], [-48 * 3600000, 1], [-48 * 3600000 - 1, 0], [1, 0]] as const) {
    let pending = true;
    let sent = 0;
    const e = { ...event, createdAt: new Date(now.getTime() + offset) };
    const s = { ...subscription, confirmedAt: new Date('2026-11-01T00:00:00Z') };
    const store: DispatchStore = {
      async withExclusiveLock(work) { await work(); return true; },
      async nextEvent() { return pending ? e : null; },
      async reserve() { return '1'; }, async finishAttempt() {},
      async finishEvent() { pending = false; },
    };
    const data: DispatchData = {
      async eligibleSubscriptions() { return [s]; },
      async references() { return { ...refs, national: { ...price, sourceDate: '01/01/2026 12:00:00' } }; },
      async validLiveEvent() { return true; },
    };
    await new AlertDispatcher(store, data, { async send() { sent++; return 'accepted'; } },
      { enabled: true }, () => now).run();
    assert.equal(sent, expected);
  }
});

test('invalid live events do not evaluate or send', async () => {
  let pending = true;
  const store: DispatchStore = {
    async withExclusiveLock(work) { await work(); return true; },
    async nextEvent() { return pending ? event : null; },
    async reserve() { throw Error('unexpected'); }, async finishAttempt() { throw Error('unexpected'); },
    async finishEvent(_id, status) { assert.equal(status, 'expired'); pending = false; },
  };
  const data: DispatchData = {
    async eligibleSubscriptions() { throw Error('unexpected'); },
    async references() { throw Error('unexpected'); },
    async validLiveEvent() { return false; },
  };
  await new AlertDispatcher(store, data, { async send() { throw Error('unexpected'); } },
    { enabled: true }, () => now).run();
});

test('lost lock connection fails closed and destroys its client', async () => {
  const client = new EventEmitter() as EventEmitter & {
    query: () => Promise<{ rows: object[] }>; release: (destroy: boolean) => void;
  };
  let destroyed = false;
  client.query = async () => ({ rows: [{ locked: true }] });
  client.release = (destroy) => { destroyed = destroy; };
  const store = new PostgresDispatchStore({ connect: async () => client } as unknown as Pool);
  await assert.rejects(store.withExclusiveLock(async () => {
    client.emit('error', new Error('disconnected'));
    await assert.rejects(store.nextEvent(), /live exclusive lock/);
  }), /connection was lost/);
  assert.equal(destroyed, true);
});
