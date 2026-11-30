import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { PostgresPriceReferences } from './price-references';

test('maps event-specific references and marks only selected event inputs', async () => {
  const adapter = new PostgresPriceReferences({
    async query(sql, values) {
      assert.deepEqual(values, ['42']);
      assert.match(sql, /\(s\.retrieved_at, s\.id\) <= \(e\.retrieved_at, e\.id\)/);
      return { rows: [{
        event_exists: true,
        provinces: [
          { provinceId: '1', price: 1.2345, sourceDate: '29/11/2026 12:00:00', retrievedAt: '2026-11-29T12:00:00Z', updated: true },
          { provinceId: '2', price: 1.2, sourceDate: '01/09/2026 12:00:00', retrievedAt: '2026-09-01T12:00:00Z', updated: false },
        ],
        national: { price: 1.2345, sourceDate: '29/11/2026 12:00:00', retrievedAt: '2026-11-29T12:00:00Z', updated: true },
      }] };
    },
  });
  const result = await adapter.references({ snapshotId: '42' });
  assert.deepEqual(result.updatedProvinceIds, ['1']);
  assert.equal(result.nationalUpdated, true);
  assert.equal(result.provinces['2']?.sourceDate, '01/09/2026 12:00:00');
  assert.equal(result.national?.price, 1.2345);
});

test('missing event fails closed', async () => {
  const adapter = new PostgresPriceReferences({
    async query() { return { rows: [{ event_exists: false, provinces: [], national: null }] }; },
  });
  await assert.rejects(adapter.references({ snapshotId: '123' }), /does not exist/);
});

test('retained data is not marked updated', async () => {
  const adapter = new PostgresPriceReferences({
    async query() {
      return { rows: [{
        event_exists: true,
        provinces: [{ provinceId: '1', price: 1, sourceDate: 'old', retrievedAt: 'old', updated: false }],
        national: null,
      }] };
    },
  });
  const result = await adapter.references({ snapshotId: '2' });
  assert.equal(result.nationalUpdated, false);
  assert.deepEqual(result.updatedProvinceIds, []);
});
