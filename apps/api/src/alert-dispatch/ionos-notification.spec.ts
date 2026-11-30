import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { IonosSmtpAdapter, MailTransport } from '../smtp/ionos-smtp';
import { NotificationMessage } from './contracts';
import { formatNotification, IonosNotificationAdapter } from './ionos-notification';

const national = {
  price: 1.2345, sourceDate: '29/11/2026 23:00:00', retrievedAt: '2026-11-29T23:24:00Z',
  dataDateFrom: '2026-11-28', dataDateTo: '2026-11-29',
  retrievedAtFrom: '2026-11-28T23:24:00Z', retrievedAtTo: '2026-11-29T23:24:00Z',
  provinceCount: 12, observationCount: 15,
};
const provincial = { price: 1.1, sourceDate: '01/10/2026 12:00:00', retrievedAt: '2026-10-01T13:00:00Z', observationCount: 3 };
const message: NotificationMessage = {
  email: 'user@example.com',
  alerts: [
    { subscriptionId: 'a', provinceId: '01', nationalTarget: null, provincialTarget: '1.3', national, provincial },
    { subscriptionId: 'b', provinceId: '02', nationalTarget: null, provincialTarget: '1.2', national, provincial: null },
  ],
};

test('formats every alert, reference, date, available count and disclaimer', () => {
  const mail = formatNotification(message);
  assert.equal(mail.to, message.email);
  for (const text of [
    'Alerta a', 'Alerta b', 'código 01', 'código 02', '1,3000 €/l', '1,2000 €/l',
    '1,2345 €/l', '1,1000 €/l', national.dataDateFrom, national.dataDateTo,
    national.retrievedAtFrom, national.retrievedAtTo, 'Observaciones: 15',
    provincial.sourceDate, provincial.retrievedAt, 'Observaciones: 3', 'Provincias incluidas: 12',
    'Media provincial: no disponible.', 'distribuidor', 'no son presupuestos de entrega a domicilio',
  ]) assert.ok(mail.text.includes(text), text);
  assert.equal(mail.text.split(provincial.sourceDate).length - 1, 1);
  assert.ok(!mail.text.includes(national.sourceDate));
});

test('does not present a partial national date when ranges are unavailable', () => {
  const text = formatNotification({
    email: message.email,
    alerts: [{ ...message.alerts[1], national: { price: 1, sourceDate: 'partial', retrievedAt: 'partial-retrieval' } }],
  }).text;
  assert.match(text, /Rango de fechas de la fuente: no disponible/);
  assert.match(text, /Rango de consultas\/importaciones: no disponible/);
  assert.doesNotMatch(text, /partial/);
});

test('handles missing national reference without assigning dates', () => {
  const text = formatNotification({
    email: message.email,
    alerts: [{ ...message.alerts[1], national: null }],
  }).text;
  assert.match(text, /Media nacional: no disponible\./);
  assert.match(text, /Media provincial: no disponible\./);
  assert.doesNotMatch(text, /Fecha de la fuente|Consulta\/importación/);
});

test('passes one formatted email through SMTP and preserves its outcome', async () => {
  for (const outcome of ['accepted', 'rejected', 'uncertain'] as const) {
    let sent = 0;
    const transport: MailTransport = {
      async sendMail(mail) {
        sent++;
        assert.deepEqual(mail, { ...formatNotification(message), from: 'sender@example.com' });
        if (outcome === 'rejected') throw { responseCode: 550, response: '550 rejected', command: 'RCPT TO' };
        return { accepted: [message.email], rejected: [], response: outcome === 'accepted' ? '250 queued' : 'unknown' };
      },
    };
    const adapter = new IonosNotificationAdapter(new IonosSmtpAdapter('sender@example.com', transport));
    assert.equal(await adapter.send(message), outcome);
    assert.equal(sent, 1);
  }
});
