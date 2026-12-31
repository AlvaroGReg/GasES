import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { subscriptionHttpSecurity } from './http-security';
import { readRateLimitConfig } from './rate-limit';
import 'reflect-metadata';
import { Body, Controller, Get, Module, Post } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { subscriptionClientIp } from './request-security';

test('Railway uses only a single valid X-Real-IP and HTTPS assertion', () => {
  const headers = { 'x-real-ip': '192.0.2.1', 'x-forwarded-proto': 'https', 'x-forwarded-for': '203.0.113.1' };
  assert.equal(subscriptionClientIp({ headers }, true), '192.0.2.1');
  assert.equal(subscriptionClientIp({ headers: { ...headers, 'x-forwarded-for': '203.0.113.2' } }, true), '192.0.2.1');
  for (const ip of ['192.0.2.1, 203.0.113.1', 'invalid', '']) {
    assert.equal(subscriptionClientIp({ headers: { ...headers, 'x-real-ip': ip } }, true), undefined);
  }
  assert.equal(subscriptionClientIp({ headers: { ...headers, 'x-forwarded-proto': 'http' } }, true), undefined);
  assert.equal(subscriptionClientIp({ headers: { ...headers, 'x-forwarded-proto': 'https,http' } }, true), undefined);
  assert.equal(subscriptionClientIp({ headers: { ...headers, 'x-real-ip': ['192.0.2.1', '203.0.113.1'] } }, true), undefined);
});

test('rate limit defaults and overrides are validated', () => {
  assert.deepEqual(readRateLimitConfig({}), {
    creationIp: 10, creationEmail: 3, endpointIp: 20,
    cancellationRequestIp: 10, cancellationRequestEmail: 3,
  });
  assert.equal(readRateLimitConfig({ SUBSCRIPTION_RATE_LIMIT_CREATION_EMAIL: '7' }).creationEmail, 7);
  assert.equal(readRateLimitConfig({ SUBSCRIPTION_RATE_LIMIT_CANCELLATION_REQUEST_IP: '8' }).cancellationRequestIp, 8);
  for (const value of ['0', '-1', '1.5', '', '9007199254740992']) {
    assert.throws(() => readRateLimitConfig({ SUBSCRIPTION_RATE_LIMIT_ENDPOINT_IP: value }));
  }
});

test('subscription security headers and HTTPS apply before body parsing', () => {
  const headers: Record<string, string> = {};
  let status = 200;
  let nextCalled = false;
  const res = {
    setHeader(name: string, value: string) { headers[name] = value; },
    status(code: number) { status = code; return this; },
    json() {},
  };
  subscriptionHttpSecurity({ path: '/subscriptions/eligible-provinces', ip: '192.0.2.1', secure: false }, res, () => { nextCalled = true; });
  assert.equal(status, 503);
  assert.equal(nextCalled, false);
  assert.equal(headers['Cache-Control'], 'no-store');
  assert.equal(headers['Referrer-Policy'], 'no-referrer');
  subscriptionHttpSecurity({ path: '/subscriptions/confirm', ip: '192.0.2.1', secure: true }, res, () => { nextCalled = true; });
  assert.equal(nextCalled, true);
  nextCalled = false;
  status = 200;
  subscriptionHttpSecurity({ path: '/operator/subscriptions/1/send', ip: '192.0.2.1', secure: false }, res, () => { nextCalled = true; });
  assert.equal(status, 503);
  assert.equal(nextCalled, false);
});

test('HTTP middleware rejects spoofed forwarding and covers malformed JSON', async () => {
  @Controller('subscriptions')
  class TestController {
    @Get('eligible-provinces') get() { return {}; }
    @Post() post(@Body() body: unknown) { return body; }
  }
  @Module({ controllers: [TestController] })
  class TestModule {}
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  const app = await NestFactory.create(TestModule, { logger: false });
  app.use(subscriptionHttpSecurity);
  try {
    await app.listen(0, '127.0.0.1');
    const url = `${await app.getUrl()}/subscriptions`;
    const spoof = await fetch(`${url}/eligible-provinces`, { headers: { 'x-forwarded-proto': 'https', 'x-forwarded-for': '192.0.2.1' } });
    assert.equal(spoof.status, 503);
    assert.equal(spoof.headers.get('cache-control'), 'no-store');
    app.getHttpAdapter().getInstance().set('trust proxy', true);
    const malformed = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-proto': 'https' }, body: '{' });
    assert.equal(malformed.status, 400);
    assert.equal(malformed.headers.get('cache-control'), 'no-store');
    assert.equal(malformed.headers.get('referrer-policy'), 'no-referrer');
  } finally {
    await app.close();
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
  }
});
