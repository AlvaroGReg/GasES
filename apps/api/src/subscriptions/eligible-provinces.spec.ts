import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { getEligibleProvinces } from './eligible-provinces';

test('eligibility uses UTC calendar days and rejects malformed or future dates', async () => {
  const dates = [
    '30/11/2026 23:59:59', '01/11/2026 00:00:00', '31/10/2026 12:00:00',
    '01/12/2026 00:00:00', '31/02/2026 12:00:00', '01/11-2026',
    '2026-11-02T23:00:00', '2026-11-02garbage',
  ];
  const result = await getEligibleProvinces({
    async query(sql) {
      assert.match(sql, /DISTINCT ON \(province_id\)/);
      assert.doesNotMatch(sql, /CURRENT_DATE/);
      return { rows: dates.map((sourceDate, i) => ({
        provinceId: `0${i}`, province: 'Province', sourceDate, observationCount: 2,
      })) };
    },
  }, () => new Date('2026-11-30T00:01:00Z'));
  assert.deepEqual(result.provinces.map((p) => p.provinceId), ['00', '01', '06']);
  assert.equal(result.provinces[0].sourceDate, dates[0]);
});

test('empty results and database failures are not confused', async () => {
  assert.deepEqual(await getEligibleProvinces({ async query() { return { rows: [] }; } }), { provinces: [] });
  await assert.rejects(getEligibleProvinces({
    async query() { throw new Error('database unavailable'); },
  }), /database unavailable/);
  await assert.rejects(getEligibleProvinces(
    { async query() { return { rows: [] }; } }, () => new Date(NaN),
  ), /Invalid eligibility clock/);
});
