import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { PostgresDispatchData, sourceInstant } from './data';

const liveUrl = 'https://sedeaplicaciones.minetur.gob.es/ServiciosRESTCarburantes/PreciosCarburantes/EstacionesTerrestres/FiltroProducto/7';
const valid = {
  source_date: '30/11/2026 12:34:56', payload_date: '30/11/2026 12:34:56',
  source_url: liveUrl, result: 'OK', stations_array: true, has_valid_price: true,
};

test('parses explicit IANA wall time and rejects DST gaps, folds and malformed dates', () => {
  assert.equal(sourceInstant('30/11/2026 12:34:56', 'Europe/Madrid')?.toISOString(), '2026-11-30T11:34:56.000Z');
  assert.equal(sourceInstant('29/03/2026 02:30:00', 'Europe/Madrid'), null);
  assert.equal(sourceInstant('25/10/2026 02:30:00', 'Europe/Madrid'), null);
  assert.equal(sourceInstant('31/02/2026 12:00:00', 'UTC'), null);
  assert.equal(sourceInstant('2026-11-30 12:00:00', 'UTC'), null);
  assert.equal(sourceInstant('30/11/2026 12:00:00', ''), null);
  assert.equal(sourceInstant('30/11/2026 12:00:00', 'invalid/zone'), null);
});

test('validates live source, successful response, payload date and observations', async () => {
  let row: Record<string, unknown> | undefined = valid;
  const adapter = new PostgresDispatchData({ async query(sql, values) {
    assert.match(sql, /station_observations/);
    assert.deepEqual(values, ['42']);
    return { rows: row ? [row] : [] };
  } });
  const check = () => adapter.validatedSourceInstant({ snapshotId: '42' }, 'Europe/Madrid');
  assert.equal((await check())?.toISOString(), '2026-11-30T11:34:56.000Z');
  for (const change of [
    { source_url: liveUrl.replace('EstacionesTerrestres/', 'EstacionesTerrestresHist/30-11-2026/') },
    { source_url: 'https://example.com/' }, { result: 'ERROR' }, { stations_array: false },
    { has_valid_price: false }, { payload_date: 'different' },
    { source_date: '30/11/2026 00:00:00', payload_date: '30/11/2026 00:00:00' },
  ]) {
    row = { ...valid, ...change };
    assert.equal(await check(), null);
  }
  row = undefined;
  assert.equal(await check(), null);
});

test('eligibility query filters before returning normalized subscriptions', async () => {
  const now = new Date('2026-11-30T12:00:00Z');
  const adapter = new PostgresDispatchData({ async query(sql, values) {
    assert.match(sql, /s\.cancelled_at IS NULL/);
    assert.match(sql, /status IN \('reserved', 'uncertain'\)/);
    assert.match(sql, /finished_at > \$1::timestamptz - interval '7 days'/);
    assert.match(sql, /lower\(trim\(a\.email\)\) = lower\(trim\(s\.email\)\)/);
    assert.deepEqual(values, [now]);
    return { rows: [{ id: '1', email: 'a@example.com', province_id: '01', target_price: '1.2345' }] };
  } });
  assert.deepEqual(await adapter.eligibleSubscriptions(now), [
    { id: '1', email: 'a@example.com', provinceId: '01', targetPrice: 1.2345 },
  ]);
});

test('references delegate to the event-specific price adapter', async () => {
  const adapter = new PostgresDispatchData({ async query(sql, values) {
    assert.match(sql, /province_snapshots/);
    assert.deepEqual(values, ['42']);
    return { rows: [{ event_exists: true, provinces: [], national: null }] };
  } });
  const result = await adapter.references({ snapshotId: '42' });
  assert.equal(result.national, null);
  assert.deepEqual(result.updatedProvinceIds, []);
});
