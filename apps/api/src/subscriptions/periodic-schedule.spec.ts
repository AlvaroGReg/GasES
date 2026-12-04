import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { latestDuePeriod } from './periodic-schedule';

function due(confirmedAt: Date, frequency: 'daily' | 'weekly', now: Date): string | null {
  return latestDuePeriod(confirmedAt, frequency, now)?.toISOString() ?? null;
}

const date = (value: string) => new Date(value);

test('daily periods start at the next UTC midnight strictly after confirmation', () => {
  const confirmedAt = date('2026-03-28T23:59:59.999Z');
  assert.equal(due(confirmedAt, 'daily', date('2026-03-28T23:59:59.999Z')), null);
  assert.equal(due(confirmedAt, 'daily', date('2026-03-29T00:00:00Z')), '2026-03-29T00:00:00.000Z');
  assert.equal(due(date('2026-03-29T00:00:00Z'), 'daily', date('2026-03-29T00:00:00Z')), null);
  assert.equal(due(confirmedAt, 'daily', date('2026-03-30T00:00:00Z')), '2026-03-30T00:00:00.000Z');
});

test('weekly periods start at the first midnight at least seven days after confirmation', () => {
  const confirmedAt = date('2026-01-01T10:00:00Z');
  assert.equal(due(confirmedAt, 'weekly', date('2026-01-08T23:59:59Z')), null);
  assert.equal(due(confirmedAt, 'weekly', date('2026-01-09T00:00:00Z')), '2026-01-09T00:00:00.000Z');
  assert.equal(due(date('2026-01-01T00:00:00Z'), 'weekly', date('2026-01-08T00:00:00Z')), '2026-01-08T00:00:00.000Z');
});

test('recovery selects only the latest missed period and preserves the original weekly anchor', () => {
  const confirmedAt = date('2026-01-01T10:00:00Z');
  assert.equal(due(confirmedAt, 'weekly', date('2026-01-27T16:00:00Z')), '2026-01-23T00:00:00.000Z');
  assert.equal(due(confirmedAt, 'weekly', date('2026-01-29T23:59:59Z')), '2026-01-23T00:00:00.000Z');
  assert.equal(due(confirmedAt, 'weekly', date('2026-01-30T00:00:00Z')), '2026-01-30T00:00:00.000Z');
  assert.equal(due(confirmedAt, 'daily', date('2026-01-27T16:00:00Z')), '2026-01-27T00:00:00.000Z');
});
