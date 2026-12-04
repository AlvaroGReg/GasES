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
