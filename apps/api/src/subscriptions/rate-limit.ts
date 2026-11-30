import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';

// Apply this additive schema during database initialization, before serving requests.
export const creationRateLimitSchema = `
  CREATE TABLE IF NOT EXISTS subscription_creation_rate_limits (
    key_hash TEXT PRIMARY KEY,
    window_started_at TIMESTAMPTZ NOT NULL,
    attempts INTEGER NOT NULL CHECK (attempts > 0)
  );
  CREATE INDEX IF NOT EXISTS subscription_creation_rate_limits_expiry_idx
    ON subscription_creation_rate_limits (window_started_at);
`;

// Apply alongside creationRateLimitSchema before serving confirmation or cancellation.
export const endpointRateLimitSchema = `
  CREATE TABLE IF NOT EXISTS subscription_endpoint_rate_limits (
    key_hash TEXT PRIMARY KEY,
    window_started_at TIMESTAMPTZ NOT NULL,
    attempts INTEGER NOT NULL CHECK (attempts > 0)
  );
  CREATE INDEX IF NOT EXISTS subscription_endpoint_rate_limits_expiry_idx
    ON subscription_endpoint_rate_limits (window_started_at);
`;

export type SubscriptionEndpoint = 'confirm' | 'cancel';
export type EndpointLimitResult =
  | { kind: 'allowed' }
  | { kind: 'ip-limited'; retryAfterSeconds: number };

/**
 * Count every POST using a trusted client IP, independently for each endpoint.
 * Database errors propagate; callers must return 503 rather than allow the request.
 */
export async function checkEndpointLimit(
  pool: Pool,
  endpoint: SubscriptionEndpoint,
  ip: string,
  limit = 20,
): Promise<EndpointLimitResult> {
  if (endpoint !== 'confirm' && endpoint !== 'cancel') throw new Error('Invalid subscription endpoint');
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Invalid endpoint rate limit');
  const key = createHash('sha256').update(`subscription-endpoint:${endpoint}:ip\0`).update(ip).digest('hex');
  if (Math.random() < 0.01) {
    await pool.query(`
      DELETE FROM subscription_endpoint_rate_limits
      WHERE window_started_at <= clock_timestamp() - INTERVAL '1 hour' AND key_hash IN (
        SELECT key_hash FROM subscription_endpoint_rate_limits
        WHERE window_started_at <= clock_timestamp() - INTERVAL '1 hour'
        ORDER BY window_started_at LIMIT 500
      )
    `);
  }
  const result = await pool.query<{ attempts: number; retry: number }>(`
    INSERT INTO subscription_endpoint_rate_limits AS limits (key_hash, window_started_at, attempts)
    VALUES ($1, clock_timestamp(), 1)
    ON CONFLICT (key_hash) DO UPDATE SET (window_started_at, attempts) = (
      SELECT CASE WHEN limits.window_started_at <= t.now - INTERVAL '1 hour'
                  THEN t.now ELSE limits.window_started_at END,
             CASE WHEN limits.window_started_at <= t.now - INTERVAL '1 hour'
                  THEN 1 ELSE LEAST(limits.attempts::BIGINT + 1, 2147483647)::INTEGER END
      FROM (SELECT clock_timestamp() AS now OFFSET 0) AS t
    )
    RETURNING attempts,
      GREATEST(1, CEIL(EXTRACT(EPOCH FROM
        (window_started_at + INTERVAL '1 hour' - clock_timestamp()))))::INTEGER AS retry
  `, [key]);
  const count = result.rows[0];
  return count.attempts > limit
    ? { kind: 'ip-limited', retryAfterSeconds: count.retry }
    : { kind: 'allowed' };
}

export type CreationLimitResult =
  | { kind: 'allowed' }
  | { kind: 'email-limited' }
  | { kind: 'ip-limited'; retryAfterSeconds: number };

function keyHash(domain: 'ip' | 'email', value: string): string {
  return createHash('sha256').update(`subscription-creation:${domain}\0`).update(value).digest('hex');
}

async function increment(client: PoolClient, key: string): Promise<{ attempts: number; retry: number }> {
  const result = await client.query<{ attempts: number; retry: number }>(`
    INSERT INTO subscription_creation_rate_limits AS limits (key_hash, window_started_at, attempts)
    VALUES ($1, clock_timestamp(), 1)
    ON CONFLICT (key_hash) DO UPDATE SET (window_started_at, attempts) = (
      SELECT CASE WHEN limits.window_started_at <= t.now - INTERVAL '1 hour'
                  THEN t.now ELSE limits.window_started_at END,
             CASE WHEN limits.window_started_at <= t.now - INTERVAL '1 hour'
                  THEN 1 ELSE LEAST(limits.attempts::BIGINT + 1, 2147483647)::INTEGER END
      FROM (SELECT clock_timestamp() AS now OFFSET 0) AS t
    )
    RETURNING attempts,
      GREATEST(1, CEIL(EXTRACT(EPOCH FROM
        (window_started_at + INTERVAL '1 hour' - clock_timestamp()))))::INTEGER AS retry
  `, [key]);
  return result.rows[0];
}

/**
 * Call only after validating the entire creation request and establishing a trusted client IP.
 * Database errors propagate: callers must fail closed, not accept the submission.
 * Every valid attempt counts against both limits, including suppressed attempts.
 */
export async function checkCreationLimit(
  pool: Pool,
  ip: string,
  email: string,
): Promise<CreationLimitResult> {
  const client = await pool.connect();
  try {
    // Bounded opportunistic cleanup happens outside the transaction holding counter locks.
    if (Math.random() < 0.01) {
      await client.query(`
        DELETE FROM subscription_creation_rate_limits
        WHERE window_started_at <= clock_timestamp() - INTERVAL '1 hour' AND key_hash IN (
          SELECT key_hash FROM subscription_creation_rate_limits
          WHERE window_started_at <= clock_timestamp() - INTERVAL '1 hour'
          ORDER BY window_started_at LIMIT 500
        )
      `);
    }
    await client.query('BEGIN');
    // Every transaction takes IP then email row locks, preventing lock-order cycles.
    const ipCount = await increment(client, keyHash('ip', ip));
    const emailCount = await increment(client, keyHash('email', email.trim().toLowerCase()));
    await client.query('COMMIT');
    if (ipCount.attempts > 10) {
      return { kind: 'ip-limited', retryAfterSeconds: ipCount.retry };
    }
    if (emailCount.attempts > 3) return { kind: 'email-limited' };
    return { kind: 'allowed' };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
