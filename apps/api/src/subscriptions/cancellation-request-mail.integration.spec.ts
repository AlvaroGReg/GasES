import { strict as assert } from 'node:assert';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import { migrateSubscriptions } from './migration';
import { migrateConfirmationAttempts } from './confirmation-mail';
import { CancellationRequestMail } from './cancellation-request-mail';

for (const outcome of ['rejected', 'uncertain'] as const) {
  test(`cancellation request records ${outcome} without retrying or exposing the bearer token`, {
    skip: !process.env.TEST_DATABASE_URL,
  }, async () => {
    const schema = `cancel_mail_${randomBytes(8).toString('hex')}`;
    const admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path=${schema}` });
    try {
      await migrateSubscriptions(pool);
      await migrateConfirmationAttempts(pool);
      await pool.query(`INSERT INTO subscription_configurations
        (email, status, national, confirmation_token_hash, confirmation_expires_at, cancellation_token_hash)
        VALUES ('user@example.com', 'active', '{"mode":"periodic","frequency":"daily"}',
          repeat('a', 64), now(), repeat('b', 64))`);
      let sends = 0;
      let messageText = '';
      const mail = new CancellationRequestMail(pool, {
        async send(message) {
          sends += 1;
          messageText = message.text;
          return outcome;
        },
      }, 'http://localhost:5173/');
      await mail.submit('user@example.com');
      assert.equal(sends, 1);
      const token = /#\/cancelar#token=([A-Za-z0-9_-]{43})/.exec(messageText)?.[1];
      assert.ok(token);
      const attempt = await pool.query<{ outcome: string }>(
        `SELECT outcome FROM subscription_mail_attempts WHERE kind = 'cancellation-request'`,
      );
      assert.deepEqual(attempt.rows, [{ outcome }]);
      const stored = await pool.query<{ token_hash: string }>(
        `SELECT token_hash FROM subscription_cancellation_tokens`,
      );
      assert.equal(stored.rows.length, 2, 'new request keeps prior cancellation token');
      assert.ok(stored.rows.every(({ token_hash }) => !messageText.includes(token_hash)));
      const config = await pool.query<{ status: string }>(
        `SELECT status FROM subscription_configurations WHERE email = 'user@example.com'`,
      );
      assert.equal(config.rows[0].status, 'active', 'requesting a link does not cancel');
      if (outcome === 'uncertain') {
        await mail.submit('user@example.com');
        assert.equal(sends, 1, 'unresolved attempts block a duplicate send');
      }
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
      await admin.end();
    }
  });
}
