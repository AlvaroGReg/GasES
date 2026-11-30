import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { IonosSmtpAdapter, MailTransport, readIonosSmtpConfig } from './ionos-smtp';

const message = { to: 'user@example.com', subject: 'Price', text: 'Price alert' };
const from = 'sender@example.com';

test('validates configuration without exposing credentials', () => {
  assert.deepEqual(
    readIonosSmtpConfig({ SMTP_USERNAME: from, SMTP_FROM: from, SMTP_PASSWORD: 'secret' }),
    { username: from, from, password: 'secret' },
  );
  assert.throws(() => readIonosSmtpConfig({ SMTP_USERNAME: from, SMTP_FROM: from }), /SMTP_PASSWORD/);
  assert.throws(() => readIonosSmtpConfig({ SMTP_USERNAME: from, SMTP_FROM: 'other@example.com', SMTP_PASSWORD: 'secret' }), /must match/);
  assert.throws(() => readIonosSmtpConfig({ SMTP_USERNAME: 'bad\naddress', SMTP_FROM: from, SMTP_PASSWORD: 'secret' }), /SMTP_USERNAME/);
});

test('accepts only explicit successful response for the single recipient', async () => {
  let sent: unknown;
  const transport: MailTransport = {
    async sendMail(mail) {
      sent = mail;
      return { accepted: [message.to], rejected: [], response: '250 queued' };
    },
  };
  assert.deepEqual(await new IonosSmtpAdapter(from, transport).send(message), { status: 'accepted' });
  assert.deepEqual(sent, { ...message, from });
});

test('classifies explicit SMTP rejections and deferrals', async () => {
  for (const code of [450, 550]) {
    const transport: MailTransport = {
      async sendMail() {
        throw { responseCode: code, response: `${code} rejected`, command: 'RCPT TO' };
      },
    };
    assert.deepEqual(await new IonosSmtpAdapter(from, transport).send(message), { status: 'rejected', responseCode: code });
  }
});

test('treats lost connections, incomplete errors and ambiguous success as uncertain', async () => {
  for (const error of [new Error('connection lost'), { responseCode: 550 }, { responseCode: 550, response: '550 rejected', command: 'unknown' }]) {
    const transport: MailTransport = { async sendMail() { throw error; } };
    assert.deepEqual(await new IonosSmtpAdapter(from, transport).send(message), { status: 'uncertain' });
  }
  const transport: MailTransport = {
    async sendMail() { return { accepted: [message.to], rejected: [], response: 'unexpected' }; },
  };
  assert.deepEqual(await new IonosSmtpAdapter(from, transport).send(message), { status: 'uncertain' });
});

test('rejects multi-recipient and header injection input before calling transport', async () => {
  const transport: MailTransport = { async sendMail() { throw new Error('must not send'); } };
  const adapter = new IonosSmtpAdapter(from, transport);
  await assert.rejects(adapter.send({ ...message, to: 'a@example.com,b@example.com' }));
  await assert.rejects(adapter.send({ ...message, to: 'a@example.com\r\nBcc: b@example.com' }));
});
