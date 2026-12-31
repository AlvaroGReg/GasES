import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { ManualSendController, ManualSendService, renderManualMessage, validOperatorToken } from './manual-send';

test('operator endpoint requires the configured bearer secret', async () => {
  const secret = 'a'.repeat(32);
  assert.equal(validOperatorToken(`Bearer ${secret}`, secret), true);
  assert.equal(validOperatorToken(`Bearer ${secret}x`, secret), false);
  assert.equal(validOperatorToken(`Bearer ${secret}`, undefined), false);
  assert.equal(validOperatorToken('Bearer short', 'short'), false);
  assert.equal(validOperatorToken(secret, secret), false);
  const original = process.env.SUBSCRIPTION_OPERATOR_TOKEN;
  process.env.SUBSCRIPTION_OPERATOR_TOKEN = secret;
  try {
    let called = false;
    const controller = new ManualSendController({ send: async (id: string) => {
      called = true;
      assert.equal(id, '123');
      return { outcome: 'accepted' };
    } } as ManualSendService);
    assert.throws(() => controller.send('123', 'Bearer wrong'));
    assert.equal(called, false);
    assert.deepEqual(await controller.send('123', `Bearer ${secret}`), { outcome: 'accepted' });
    assert.equal(called, true);
  } finally {
    if (original === undefined) delete process.env.SUBSCRIPTION_OPERATOR_TOKEN;
    else process.env.SUBSCRIPTION_OPERATOR_TOKEN = original;
  }
});

test('manual message renders all selected reasons normally, regardless of threshold', () => {
  const result = renderManualMessage('1', 'user@example.com', {
    cancellationToken: 'token', snapshotIds: [], scopes: [],
    preferences: { national: { mode: 'threshold', targetPrice: '1.5' },
      provincial: { mode: 'periodic', frequency: 'weekly', provinceId: '01' } },
  }, {
    national: { price: 1.85, provinceCount: 1, stationObservationCount: 2,
      dataDateFrom: '2026-01-01', dataDateTo: '2026-01-02', retrievedAtFrom: 'a', retrievedAtTo: 'b',
      calculatedAt: '2026-01-02' },
    provinces: [{ provinceId: '01', province: 'Álava', price: 1.9, observationCount: 2,
      dataDate: '2026-01-02', sourceDate: '2026-01-02', retrievedAt: 'b' }],
  }, 'https://example.com', new Date('2026-01-03T00:00:00Z'));
  assert.match(result.text, /Alerta de precio/);
  assert.match(result.text, /Umbral nacional: objetivo 1\.5 €/);
  assert.match(result.text, /Precio actual: 1\.8500 €/);
  assert.match(result.text, /Resumen periódico: provincial/);
  assert.match(result.text, /Provincia Álava: 1\.90 €/);
  assert.doesNotMatch(result.text, /manual/i);
  assert.match(result.text, /cancelar#token=token/);
});
