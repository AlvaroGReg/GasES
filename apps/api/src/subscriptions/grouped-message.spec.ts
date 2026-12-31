import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { renderGroupedMessage } from './grouped-message';

const now = new Date('2026-12-01T00:00:00Z');
const cancellationUrl = 'https://example.test/#/cancel?token=individual';
const reference = { price: 1.2345, sourceDate: '01/11/2026 12:00:00', retrievedAt: '2026-11-01T12:30:00Z' };

test('groups threshold reasons and summaries with latest dated context and cancellation', () => {
  const message = renderGroupedMessage({
    email: 'user@example.com', provinceId: '02', now, cancellationUrl,
    alerts: [{ subscriptionId: 'id', provinceId: '02', nationalTarget: '1.2345',
      provincialTarget: '1.3000', national: reference, provincial: reference }],
    summaryScopes: ['national', 'provincial'],
    references: {
      national: { price: 1.2, provinceCount: 2, stationObservationCount: 3,
        dataDateFrom: '29/11/2026 00:00:00', dataDateTo: '30/11/2026 00:00:00' },
      provinces: [{ provinceId: '02', province: 'Albacete', price: 1.2345,
        observationCount: 2, sourceDate: '01/10/2026 12:00:00' }],
    },
  });
  assert.equal(message.to, 'user@example.com');
  assert.match(message.text, /Alerta de precio/);
  assert.match(message.text, /Umbral nacional: objetivo 1\.2345 €\/l\. Precio actual: 1\.2345 €\/l\./);
  assert.match(message.text, /Umbral provincial \(Albacete\): objetivo 1\.3000 €\/l\./);
  assert.doesNotMatch(message.text, /código 02|Umbral[^\n]*€\/l;/);
  assert.match(message.text, /Resumen periódico: nacional y provincial/);
  assert.match(message.text, /Nacional: 1\.20/);
  assert.match(message.text, /01\/10\/2026 12:00:00; 2 observaciones; datos obsoletos/);
  assert.match(message.text, /cobertura es limitada/);
  assert.match(message.text, /distribuidor/);
  assert.ok(message.text.includes(cancellationUrl));
  assert.match(message.html, /logo-email\.svg/);
  assert.match(message.html, /font-size:11px/);
  assert.match(message.html, /href="https:\/\/example\.test\/#\/cancel\?token=individual"/);
  assert.match(message.html, /Los precios proceden de estaciones terrestres/);
  assert.match(message.html, /Precio actual:/);
  assert.doesNotMatch(message.html, /código 02|€\/l;/);
  assert.match(message.html, /font-size:13px;color:#0a3b3d">Nacional:/);
  assert.match(message.html, /font-size:13px;color:#0a3b3d">Provincia Albacete:/);
});

test('threshold-only message reports unavailable province without inventing a date', () => {
  const message = renderGroupedMessage({
    email: 'user@example.com', provinceId: '02', now, cancellationUrl,
    alerts: [{ subscriptionId: 'id', provinceId: '02', nationalTarget: '1.2500',
      provincialTarget: null, national: reference, provincial: null }],
    references: { national: null, provinces: [] },
  });
  assert.match(message.text, /Provincia 02: no disponible/);
  assert.doesNotMatch(message.text, /Resumen periódico/);
  assert.doesNotMatch(message.text, /2026-12-01/);
});

test('summary-only national message does not invent a provincial selection', () => {
  const message = renderGroupedMessage({
    email: 'user@example.com', provinceId: null, now, cancellationUrl,
    summaryScopes: ['national'], references: { national: null, provinces: [] },
  });
  assert.match(message.text, /Resumen periódico: nacional/);
  assert.match(message.text, /Nacional: no disponible/);
  assert.doesNotMatch(message.text, /Provincia /);
  assert.doesNotMatch(message.text, /Umbral/);
});
