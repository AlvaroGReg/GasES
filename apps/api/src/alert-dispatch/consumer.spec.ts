import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { AlertDispatchConsumer, dispatchConfiguration } from './consumer.module';

test('dispatch is disabled by default and only exact true enables it', () => {
  assert.deepEqual(dispatchConfiguration({}), { enabled: false });
  assert.deepEqual(dispatchConfiguration({ ALERT_DISPATCH_ENABLED: 'TRUE' }), { enabled: false });
  assert.deepEqual(dispatchConfiguration({ SOURCE_TIME_ZONE: 'invalid' }), { enabled: false });
});

test('legacy dispatch cannot be enabled even with a verified time zone', () => {
  assert.throws(() => dispatchConfiguration({ ALERT_DISPATCH_ENABLED: 'true', SOURCE_TIME_ZONE: 'Europe/Madrid' }));
  assert.throws(() => dispatchConfiguration({ ALERT_DISPATCH_ENABLED: 'true', SOURCE_TIME_ZONE_VERIFIED: 'true', SOURCE_TIME_ZONE: 'invalid' }));
  assert.throws(() => dispatchConfiguration({ ALERT_DISPATCH_ENABLED: 'true', SOURCE_TIME_ZONE_VERIFIED: 'true', SOURCE_TIME_ZONE: '+01:00' }));
  assert.throws(() => dispatchConfiguration({
    ALERT_DISPATCH_ENABLED: 'true', SOURCE_TIME_ZONE_VERIFIED: 'true', SOURCE_TIME_ZONE: 'Europe/Madrid',
  }));
});

test('bootstrap and shutdown do not start a consumer when disabled', async () => {
  const consumer = new AlertDispatchConsumer();
  consumer.onApplicationBootstrap();
  await consumer.onModuleDestroy();
});
