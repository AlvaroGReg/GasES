import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { GroupedScheduler } from './grouped-scheduler';
import { DispatchEvent, Subscription } from '../alert-dispatch/contracts';
import { PeriodicConfiguration } from './periodic-store';

test('one reservation groups a qualifying event and a due period; recovery does not depend on ingestion', async () => {
  const now = new Date('2026-03-02T00:01:00Z');
  const subscription: Subscription = { id: '1', email: 'a@example.com', confirmedAt: new Date('2026-02-01'),
    national: { mode: 'threshold', targetPrice: '1.2' },
    provincial: { provinceId: '01', mode: 'periodic', frequency: 'daily' } };
  const periodic: PeriodicConfiguration = { ...subscription, lastAttempted: {} };
  const event: DispatchEvent = { snapshotId: '1', createdAt: new Date('2026-03-02T00:00:00Z'),
    retrievedAt: new Date('2026-03-02T00:00:00Z') };
  const queue = [event];
  const completed: string[] = [];
  const sent: Array<{ snapshots: string[]; scopes: string[]; alerts: boolean }> = [];
  const scheduler = new GroupedScheduler({
    async withExclusiveLock(run) { await run(); return true; },
    async nextEvent() { return queue.shift() ?? null; },
    async finishEvent(id) { completed.push(id); },
  }, {
    async eligibleSubscriptions() { return [subscription]; },
    async validLiveEvent() { return true; },
    async references() { return { national: { price: 1, sourceDate: '2026-03-01', retrievedAt: now.toISOString() },
      provinces: {}, nationalUpdated: true, updatedProvinceIds: [] }; },
  }, { async listActiveConfigurations() { return [periodic]; } }, {
    async reserveAndSend(_config, snapshots, periods, _now, send) {
      await send({ cancellationToken: 'token', snapshotIds: snapshots, scopes: periods.map(p => p.scope) });
    },
  }, async (_configuration, alerts, reservation) => {
    sent.push({ snapshots: reservation.snapshotIds, scopes: reservation.scopes, alerts: !!alerts });
    return 'accepted';
  }, () => now);
  await scheduler.run();
  assert.deepEqual(completed, ['1']);
  assert.deepEqual(sent, [{ snapshots: ['1'], scopes: ['provincial'], alerts: true }]);
  await scheduler.run();
  assert.deepEqual(sent[1], { snapshots: [], scopes: ['provincial'], alerts: false });
});

test('future and expired signals never trigger alerts', async () => {
  const now = new Date('2026-03-02T00:00:00Z');
  const queue = [
    { snapshotId: '1', createdAt: new Date(now.getTime() + 1), retrievedAt: now },
    { snapshotId: '2', createdAt: new Date(now.getTime() - 172800001), retrievedAt: now },
  ];
  const statuses: string[] = [];
  const scheduler = new GroupedScheduler({
    async withExclusiveLock(run) { await run(); return true; },
    async nextEvent() { return queue.shift() ?? null; },
    async finishEvent(_id, status) { statuses.push(status); },
  }, {
    async eligibleSubscriptions() { return []; },
    async validLiveEvent() { throw new Error('must not inspect invalid signal'); },
    async references() { throw new Error('must not calculate invalid signal'); },
  }, { async listActiveConfigurations() { return []; } }, {
    async reserveAndSend() { throw new Error('must not send'); },
  }, async () => { throw new Error('must not send'); }, () => now);
  await scheduler.run();
  assert.deepEqual(statuses, ['expired', 'expired']);
});

test('a failing event does not prevent summaries and remains pending for recovery', async () => {
  const now = new Date('2026-03-02T00:01:00Z');
  const subscription: Subscription = { id: '1', email: 'a@example.com', confirmedAt: new Date('2026-02-01'),
    national: { mode: 'periodic', frequency: 'daily' }, provincial: null };
  const event: DispatchEvent = { snapshotId: '1', createdAt: now, retrievedAt: now };
  let completed = false;
  let fail = true;
  const sends: string[][] = [];
  const scheduler = new GroupedScheduler({
    async withExclusiveLock(run) { await run(); return true; },
    async nextEvent() { return completed ? null : event; },
    async finishEvent() { completed = true; },
  }, {
    async eligibleSubscriptions() { return [subscription]; },
    async validLiveEvent() { return true; },
    async references() {
      if (fail) throw new Error('reference failure');
      return { national: null, provinces: {}, nationalUpdated: false, updatedProvinceIds: [] };
    },
  }, { async listActiveConfigurations() { return [{ ...subscription, lastAttempted: {} }]; } }, {
    async reserveAndSend(_configuration, _snapshots, periods, _now, send) {
      sends.push(periods.map(period => period.scope));
      await send({ cancellationToken: 'token', snapshotIds: [], scopes: periods.map(period => period.scope) });
    },
  }, async () => 'accepted', () => now);
  await assert.rejects(scheduler.run(), /reference failure/);
  assert.equal(completed, false);
  assert.deepEqual(sends, [['national']]);
  fail = false;
  await scheduler.run();
  assert.equal(completed, true);
});

test('summaries precede a backlog and a run yields at the next UTC day', async () => {
  let now = new Date('2026-03-02T23:59:00Z');
  const subscription: Subscription = { id: '1', email: 'a@example.com', confirmedAt: new Date('2026-02-01'),
    national: { mode: 'periodic', frequency: 'daily' }, provincial: null };
  const order: string[] = [];
  let next = 0;
  const scheduler = new GroupedScheduler({
    async withExclusiveLock(run) { await run(); return true; },
    async nextEvent() {
      next++;
      return { snapshotId: String(next), createdAt: new Date('2026-03-02T23:00:00Z'),
        retrievedAt: new Date('2026-03-02T23:00:00Z') };
    },
    async finishEvent(id) {
      order.push(`event ${id}`);
      if (id === '2') now = new Date('2026-03-03T00:00:00Z');
    },
  }, {
    async eligibleSubscriptions() { return [subscription]; },
    async validLiveEvent() { return true; },
    async references() { return { national: null, provinces: {}, nationalUpdated: false, updatedProvinceIds: [] }; },
  }, { async listActiveConfigurations() { return [{ ...subscription, lastAttempted: {} }]; } }, {
    async reserveAndSend(_configuration, _snapshots, periods, _now, send) {
      order.push('summary');
      await send({ cancellationToken: 'token', snapshotIds: [], scopes: periods.map(period => period.scope) });
    },
  }, async () => 'accepted', () => now);
  await scheduler.run();
  assert.deepEqual(order, ['summary', 'event 1', 'event 2']);
  assert.equal(next, 2);
});

test('a slow threshold send does not delay a different recipient’s due summary', async () => {
  const now = new Date('2026-03-02T00:01:00Z');
  const threshold: Subscription = { id: '1', email: 'a@example.com', confirmedAt: new Date('2026-02-01'),
    national: { mode: 'threshold', targetPrice: '1.2' }, provincial: null };
  const summary: Subscription = { id: '2', email: 'b@example.com', confirmedAt: new Date('2026-02-01'),
    national: { mode: 'periodic', frequency: 'daily' }, provincial: null };
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let summarySent!: () => void;
  const summaryDone = new Promise<void>(resolve => { summarySent = resolve; });
  let pending = true;
  const scheduler = new GroupedScheduler({
    async withExclusiveLock(run) { await run(); return true; },
    async nextEvent() { return pending ? { snapshotId: '1', createdAt: now, retrievedAt: now } : null; },
    async finishEvent() { pending = false; },
  }, {
    async eligibleSubscriptions() { return [threshold, summary]; },
    async validLiveEvent() { return true; },
    async references() { return { national: { price: 1, sourceDate: '2026-03-01', retrievedAt: now.toISOString() },
      provinces: {}, nationalUpdated: true, updatedProvinceIds: [] }; },
  }, { async listActiveConfigurations() { return [{ ...summary, lastAttempted: {} }]; } }, {
    async reserveAndSend(configuration, snapshots, periods, _now, send) {
      await send({ cancellationToken: 'token', snapshotIds: snapshots, scopes: periods.map(p => p.scope) });
      if (configuration.id === '2') summarySent();
    },
  }, async configuration => {
    if (configuration.id === '1') await held;
    return 'accepted';
  }, () => now);
  const run = scheduler.run();
  await summaryDone;
  release();
  await run;
});
