import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { readResendConfig, ResendAdapter } from './resend';

const config = { apiKey: 're_test_secret', from: 'sender@example.com' };
const message = { to: 'recipient@example.com', subject: 'Test', text: 'Hello' };

test('validates Resend configuration without exposing credentials', () => {
  assert.deepEqual(readResendConfig({ RESEND_API_KEY: config.apiKey, RESEND_FROM: config.from }), config);
  assert.throws(() => readResendConfig({ RESEND_FROM: config.from }), /RESEND_API_KEY/);
  assert.throws(() => readResendConfig({ RESEND_API_KEY: config.apiKey }), /RESEND_FROM/);
});

test('sends one recipient through Resend HTTPS and accepts only a response with an id', async () => {
  let request: { url: string; init?: RequestInit } | undefined;
  const adapter = new ResendAdapter(config, async (url, init) => {
    request = { url: String(url), init };
    return Response.json({ id: 'email-id' }, { status: 201 });
  });
  assert.deepEqual(await adapter.send(message), { status: 'accepted' });
  assert.equal(request?.url, 'https://api.resend.com/emails');
  assert.equal(new Headers(request?.init?.headers).get('authorization'), `Bearer ${config.apiKey}`);
  assert.deepEqual(JSON.parse(String(request?.init?.body)), {
    from: config.from, to: [message.to], subject: message.subject, text: message.text,
  });
});

test('includes HTML when the message provides it', async () => {
  let payload: Record<string, unknown> | undefined;
  const adapter = new ResendAdapter(config, async (_url, init) => {
    payload = JSON.parse(String(init?.body));
    return Response.json({ id: 'email-id' }, { status: 201 });
  });
  await adapter.send({ ...message, html: '<p>Hello</p>' });
  assert.equal(payload?.html, '<p>Hello</p>');
  assert.equal(payload?.text, message.text);
});

test('classifies explicit provider rejection and ambiguous outcomes without retrying', async () => {
  let calls = 0;
  const adapter = new ResendAdapter(config, async () => {
    calls++;
    return new Response('rejected', { status: 422 });
  });
  assert.deepEqual(await adapter.send(message), { status: 'rejected', responseCode: 422 });
  const uncertain = new ResendAdapter(config, async () => {
    calls++;
    return new Response('provider error', { status: 503 });
  });
  assert.deepEqual(await uncertain.send(message), { status: 'uncertain' });
  assert.equal(calls, 2);
  const interrupted = new ResendAdapter(config, async () => { throw new Error('connection lost'); });
  assert.deepEqual(await interrupted.send(message), { status: 'uncertain' });
});

test('does not send malformed recipient addresses', async () => {
  const adapter = new ResendAdapter(config, async () => { throw new Error('must not send'); });
  await assert.rejects(adapter.send({ ...message, to: 'recipient@example.com,other@example.com' }));
});
