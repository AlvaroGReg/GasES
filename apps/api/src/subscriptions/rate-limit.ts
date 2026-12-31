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
  CREATE TABLE IF NOT EXISTS subscription_rate_limit_totals (
    day DATE NOT NULL,
    category TEXT NOT NULL,
    throttled BIGINT NOT NULL DEFAULT 0,
    PRIMARY KEY (day, category)
  );
`;

export const cancellationRequestRateLimitSchema = `
  CREATE TABLE IF NOT EXISTS subscription_cancellation_request_rate_limits (
    key_hash TEXT PRIMARY KEY,
    window_started_at TIMESTAMPTZ NOT NULL,
    attempts INTEGER NOT NULL CHECK (attempts > 0)
  );
  CREATE INDEX IF NOT EXISTS subscription_cancellation_request_rate_limits_expiry_idx
    ON subscription_cancellation_request_rate_limits (window_started_at);
`;

export type RateLimitConfig = {
  creationIp: number; creationEmail: number; endpointIp: number;
  cancellationRequestIp: number; cancellationRequestEmail: number;
};

export function readRateLimitConfig(env: NodeJS.ProcessEnv): RateLimitConfig {
  const read = (name: string, fallback: number): number => {
    const value = env[name];
    if (value === undefined) return fallback;
    if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) {
      throw new Error(`${name} must be a positive safe integer`);
    }
    return Number(value);
  };
  return {
    creationIp: read('SUBSCRIPTION_RATE_LIMIT_CREATION_IP', 10),
    creationEmail: read('SUBSCRIPTION_RATE_LIMIT_CREATION_EMAIL', 3),
    endpointIp: read('SUBSCRIPTION_RATE_LIMIT_ENDPOINT_IP', 20),
    cancellationRequestIp: read('SUBSCRIPTION_RATE_LIMIT_CANCELLATION_REQUEST_IP', 10),
    cancellationRequestEmail: read('SUBSCRIPTION_RATE_LIMIT_CANCELLATION_REQUEST_EMAIL', 3),
  };
}

async function recordThrottle(db: Pick<Pool, 'query'> | PoolClient, category: string): Promise<void> {
  await db.query(`INSERT INTO subscription_rate_limit_totals (day, category, throttled)
    VALUES ((clock_timestamp() AT TIME ZONE 'UTC')::date, $1, 1)
    ON CONFLICT (day, category) DO UPDATE
    SET throttled = subscription_rate_limit_totals.throttled + 1`, [category]);
}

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
  if (count.attempts > limit) await recordThrottle(pool, endpoint);
  return count.attempts > limit
    ? { kind: 'ip-limited', retryAfterSeconds: count.retry }
    : { kind: 'allowed' };
}

export async function checkCancellationRequestLimit(
  pool: Pool, ip: string, email: string, limits: { ip: number; email: number } = { ip: 10, email: 3 },
): Promise<CreationLimitResult> {
  const client = await pool.connect();
  const key = (domain: 'ip' | 'email', value: string) =>
    createHash('sha256').update(`subscription-cancellation-request:${domain}\0`).update(value).digest('hex');
  const incrementRequest = async (hash: string) => {
    const result = await client.query<{ attempts: number; retry: number }>(`
      INSERT INTO subscription_cancellation_request_rate_limits AS limits
        (key_hash, window_started_at, attempts) VALUES ($1, clock_timestamp(), 1)
      ON CONFLICT (key_hash) DO UPDATE SET (window_started_at, attempts) = (
        SELECT CASE WHEN limits.window_started_at <= t.now - INTERVAL '1 hour' THEN t.now ELSE limits.window_started_at END,
          CASE WHEN limits.window_started_at <= t.now - INTERVAL '1 hour' THEN 1
            ELSE LEAST(limits.attempts::BIGINT + 1, 2147483647)::INTEGER END
        FROM (SELECT clock_timestamp() AS now OFFSET 0) t
      )
      RETURNING attempts, GREATEST(1, CEIL(EXTRACT(EPOCH FROM
        (window_started_at + INTERVAL '1 hour' - clock_timestamp()))))::INTEGER AS retry
    `, [hash]);
    return result.rows[0];
  };
  try {
    await client.query('BEGIN');
    const ipCount = await incrementRequest(key('ip', ip));
    const emailCount = await incrementRequest(key('email', email.trim().toLowerCase()));
    const category = ipCount.attempts > limits.ip ? 'cancellation-request-ip'
      : emailCount.attempts > limits.email ? 'cancellation-request-email' : null;
    if (category) await recordThrottle(client, category);
    await client.query('COMMIT');
    if (ipCount.attempts > limits.ip) return { kind: 'ip-limited', retryAfterSeconds: ipCount.retry };
    if (emailCount.attempts > limits.email) return { kind: 'email-limited' };
    return { kind: 'allowed' };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally { client.release(); }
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
  limits: Pick<RateLimitConfig, 'creationIp' | 'creationEmail'> = { creationIp: 10, creationEmail: 3 },
): Promise<CreationLimitResult> {
  if (![limits.creationIp, limits.creationEmail].every((n) => Number.isSafeInteger(n) && n > 0)) throw new Error('Invalid creation rate limit');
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
    const category = ipCount.attempts > limits.creationIp ? 'creation-ip' :
      emailCount.attempts > limits.creationEmail ? 'creation-email' : null;
    if (category) await recordThrottle(client, category);
    await client.query('COMMIT');
    if (ipCount.attempts > limits.creationIp) {
      return { kind: 'ip-limited', retryAfterSeconds: ipCount.retry };
    }
    if (emailCount.attempts > limits.creationEmail) return { kind: 'email-limited' };
    return { kind: 'allowed' };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
