import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { validateNewSubscription } from './subscription-input';

test('normalizes email and preserves independent modes and exact prices', () => {
  assert.deepEqual(validateNewSubscription({
    email: ' User+tag@Example.COM ', national: { mode: 'threshold', targetPrice: '1.2500' },
    provincial: { provinceId: '01', mode: 'periodic', frequency: 'weekly' },
  }), { valid: true, value: {
    email: 'user+tag@example.com', national: { mode: 'threshold', targetPrice: '1.2500' },
    provincial: { provinceId: '01', mode: 'periodic', frequency: 'weekly' },
  } });
  assert.equal(validateNewSubscription({
    email: 'a@example.com', national: null,
    provincial: { provinceId: '28', mode: 'threshold', targetPrice: '0.0001' },
  }).valid, true);
  assert.equal(validateNewSubscription({
    email: 'a@example.com', national: { mode: 'periodic', frequency: 'daily' }, provincial: null,
  }).valid, true);
});

test('rejects invalid bodies, scopes, unknown fields and mode combinations', () => {
  const base = { email: 'a@example.com', national: { mode: 'periodic', frequency: 'daily' }, provincial: null };
  for (const input of [
    null, [], 'text', {}, { ...base, national: null }, { ...base, extra: true },
    { ...base, national: { mode: 'periodic', frequency: 'daily', extra: true } },
    { ...base, national: { mode: 'periodic', frequency: 'weekly', targetPrice: null } },
    { ...base, national: { mode: 'threshold', targetPrice: '1', frequency: 'daily' } },
    { ...base, national: { mode: 'periodic', frequency: 'monthly' } },
    { ...base, national: { mode: 'other' } },
    { ...base, provincial: { mode: 'periodic', frequency: 'daily', provinceId: '' } },
    { ...base, provincial: { mode: 'periodic', frequency: 'daily', provinceId: 28 } },
  ]) assert.equal(validateNewSubscription(input).valid, false);
});

test('requires positive decimal strings with no more than four fractional digits', () => {
  for (const price of ['0', '0.0000', '-1', '+1', '.5', '1.', '1.00001', '1e2', ' 1', 1, null]) {
    const result = validateNewSubscription({ email: 'a@example.com', national: { mode: 'threshold', targetPrice: price }, provincial: null });
    assert.equal(result.valid, false);
    if (!result.valid) assert.ok(result.errors['national.targetPrice']);
  }
});

test('uses conservative mailbox syntax and never returns submitted values in errors', () => {
  for (const email of ['a..b@example.com', '.a@example.com', 'a.@example.com', 'a@example', 'a@example.com\r\nBcc:x@y.com', `${'a'.repeat(65)}@example.com`]) {
    const result = validateNewSubscription({ email, national: null, provincial: null });
    assert.equal(result.valid, false);
    if (!result.valid) {
      assert.ok(result.errors.email);
      assert.ok(!JSON.stringify(result.errors).includes(email));
    }
  }
});
