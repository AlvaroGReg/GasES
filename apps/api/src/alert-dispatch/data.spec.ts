import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { PostgresDispatchData } from './data';

const liveUrl = 'https://sedeaplicaciones.minetur.gob.es/ServiciosRESTCarburantes/PreciosCarburantes/EstacionesTerrestres/FiltroProducto/7';
const event = { snapshotId: '42', createdAt: new Date('2026-11-30T12:00:00Z'), retrievedAt: new Date('2026-11-30T12:00:00Z') };
const valid = {
  source_date: '30/11/2026 12:34:56', payload_date: '30/11/2026 12:34:56',
  source_url: liveUrl, result: 'OK', stations_array: true, has_valid_price: true,
};

test('validates live origin, response, matching source date and valid observations', async () => {
  let row: Record<string, unknown> | undefined = valid;
  const adapter = new PostgresDispatchData({ async query(sql, values) {
    assert.match(sql, /station_observations/);
    assert.match(sql, /o\.price > 0/);
    assert.deepEqual(values, ['42']);
    return { rows: row ? [row] : [] };
  } });
  const check = () => adapter.validLiveEvent(event);
  assert.equal(await check(), true);
  for (const change of [
    { source_url: liveUrl.replace('EstacionesTerrestres/', 'EstacionesTerrestresHist/30-11-2026/') },
    { source_url: 'https://example.com/' }, { result: 'ERROR' }, { stations_array: false },
    { stations_array: null }, { has_valid_price: false }, { payload_date: 'different' },
    { source_date: null },
  ]) {
    row = { ...valid, ...change };
    assert.equal(await check(), false, JSON.stringify(change));
  }
  row = undefined;
  assert.equal(await check(), false);
});

test('checks calendar syntax without timezone or source age assumptions', async () => {
  let date = '';
  const adapter = new PostgresDispatchData({ async query() {
    return { rows: [{ ...valid, source_date: date, payload_date: date }] };
  } });
  for (date of ['01/01/2020 12:00:00', '29/03/2026 02:30:00', '25/10/2026 02:30:00', '29/02/2024 1:00:00', '31/12/2099 23:59:59']) {
    assert.equal(await adapter.validLiveEvent(event), true, date);
  }
  for (date of ['01/01/2020 00:00:00', '29/02/2026 12:00:00', '31/04/2026 12:00:00', '00/01/2026 12:00:00', '01/13/2026 12:00:00', '01/01/0000 12:00:00', '01/01/2026 24:00:00', '01/01/2026 12:60:00', '01/01/2026 12:00:60', '2026-11-30 12:00:00', '30/11/2026 12:00:00Z']) {
    assert.equal(await adapter.validLiveEvent(event), false, date);
  }
});

test('reads confirmed active configurations without a cooldown', async () => {
  const now = new Date('2026-11-30T12:00:00Z');
  const national = { mode: 'threshold', targetPrice: '1.2345' };
  const provincial = { mode: 'periodic', frequency: 'weekly', provinceId: '01' };
  const adapter = new PostgresDispatchData({ async query(sql, values) {
    assert.match(sql, /FROM subscription_configurations s/);
    assert.match(sql, /s\.status = 'active'/);
    assert.match(sql, /s\.confirmed_at IS NOT NULL/);
    assert.doesNotMatch(sql, /alert_dispatch_attempts|interval|cooldown/i);
    assert.deepEqual(values, []);
    return { rows: [
      { id: '1', email: 'a@example.com', confirmed_at: '2026-11-29T12:00:00Z', national, provincial },
      { id: '2', email: 'b@example.com', confirmed_at: now, national: null, provincial },
    ] };
  } });
  assert.deepEqual(await adapter.eligibleSubscriptions(now), [
    { id: '1', email: 'a@example.com', confirmedAt: new Date('2026-11-29T12:00:00Z'), national, provincial },
    { id: '2', email: 'b@example.com', confirmedAt: now, national: null, provincial },
  ]);
});

test('references delegate to the event-specific price adapter', async () => {
  const adapter = new PostgresDispatchData({ async query(sql, values) {
    assert.match(sql, /province_snapshots/);
    assert.deepEqual(values, ['42']);
    return { rows: [{ event_exists: true, provinces: [], national: null }] };
  } });
  const result = await adapter.references(event);
  assert.equal(result.national, null);
  assert.deepEqual(result.updatedProvinceIds, []);
});
