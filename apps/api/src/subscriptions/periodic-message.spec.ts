import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { renderSummary } from './periodic-message';

test('unavailable references never acquire an invented price or date', () => {
  const message = renderSummary({ national: null, provinces: [] }, '2',
    ['national', 'provincial'], 'https://example.test/cancel', new Date('2026-12-01T00:00:00Z'));
  assert.match(message.text, /Nacional: no disponible/);
  assert.match(message.text, /Provincia 2: no disponible/);
  assert.doesNotMatch(message.text, /2026-12-01|€\/l/);
});

test('old provincial context retains the source date and is marked stale', () => {
  const message = renderSummary({
    national: null,
    provinces: [{ provinceId: '2', province: 'Albacete', price: 1.2345,
      observationCount: 2, sourceDate: '01/10/2026 12:00:00' }],
  }, '2', ['provincial'], 'https://example.test/cancel', new Date('2026-12-01T00:00:00Z'));
  assert.match(message.text, /01\/10\/2026 12:00:00/);
  assert.match(message.text, /datos obsoletos/);
  assert.match(message.text, /1\.23 €/);
});
