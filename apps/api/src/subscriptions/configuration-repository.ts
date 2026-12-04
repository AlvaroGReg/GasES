import { Pool, PoolClient } from 'pg';

export type ReferencePreference =
  | { mode: 'threshold'; targetPrice: string }
  | { mode: 'periodic'; frequency: 'daily' | 'weekly' };

// Structurally compatible with the validated creation input.
export interface SubscriptionConfigurationInput {
  email: string;
  national: ReferencePreference | null;
  provincial: (ReferencePreference & { provinceId: string }) | null;
}

export interface SubscriptionTokenHashes {
  confirmationTokenHash: string;
  cancellationTokenHash: string;
}

// The caller owns the transaction and normalized-email advisory lock.
export async function preparePendingForMail(
  client: PoolClient, configuration: SubscriptionConfigurationInput,
  tokens: SubscriptionTokenHashes & { confirmationExpiresAt: Date },
): Promise<boolean> {
  const active = await client.query(
    "SELECT 1 FROM subscription_configurations WHERE email = $1 AND status = 'active'", [configuration.email],
  );
  if (active.rowCount !== 0) return false;
  const result = await client.query<{ id: string }>(`
    INSERT INTO subscription_configurations
      (email, national, provincial, confirmation_token_hash, confirmation_expires_at, cancellation_token_hash)
    VALUES ($1, $2::jsonb, $3::jsonb, $4, $5, $6)
    ON CONFLICT (email) WHERE status = 'pending' DO UPDATE SET
      national = EXCLUDED.national, provincial = EXCLUDED.provincial,
      confirmation_token_hash = EXCLUDED.confirmation_token_hash,
      confirmation_expires_at = EXCLUDED.confirmation_expires_at,
      cancellation_token_hash = EXCLUDED.cancellation_token_hash
    RETURNING id
  `, [configuration.email, configuration.national === null ? null : JSON.stringify(configuration.national),
    configuration.provincial === null ? null : JSON.stringify(configuration.provincial),
    tokens.confirmationTokenHash, tokens.confirmationExpiresAt, tokens.cancellationTokenHash]);
  await client.query(
    'INSERT INTO subscription_cancellation_tokens (configuration_id, token_hash) VALUES ($1, $2) ON CONFLICT (configuration_id, token_hash) DO NOTHING',
    [result.rows[0].id, tokens.cancellationTokenHash],
  );
  return true;
}

export class CancellationUnavailableError extends Error {
  constructor() {
    super('Cancellation temporarily unavailable; please retry.');
  }
}

export class SubscriptionConfigurationRepository {
  constructor(private readonly pool: Pool) {}

  async replacePending(configuration: SubscriptionConfigurationInput, tokens?: SubscriptionTokenHashes): Promise<boolean> {
    const email = configuration.email.trim().toLowerCase();
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // Activation/cancellation code must acquire this same lock before changing status.
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('gases.subscription.email:' || $1, 0))", [email]);
      const active = await client.query(
        "SELECT 1 FROM subscription_configurations WHERE email = $1 AND status = 'active'", [email],
      );
      let replaced = false;
      if (active.rowCount === 0) {
        const result = await client.query<{ id: string }>(`
          INSERT INTO subscription_configurations (email, national, provincial, confirmation_token_hash,
            confirmation_expires_at, cancellation_token_hash)
          VALUES ($1, $2::jsonb, $3::jsonb, $4,
            CASE WHEN $4::text IS NULL THEN NULL ELSE clock_timestamp() + interval '24 hours' END, $5)
          ON CONFLICT (email) WHERE status = 'pending' DO UPDATE SET
            national = EXCLUDED.national,
            provincial = EXCLUDED.provincial,
            confirmation_token_hash = EXCLUDED.confirmation_token_hash,
            confirmation_expires_at = EXCLUDED.confirmation_expires_at,
            cancellation_token_hash = EXCLUDED.cancellation_token_hash
          RETURNING id
        `, [email, configuration.national === null ? null : JSON.stringify(configuration.national),
          configuration.provincial === null ? null : JSON.stringify(configuration.provincial),
          tokens?.confirmationTokenHash ?? null, tokens?.cancellationTokenHash ?? null]);
        if (tokens) {
          await client.query(
            'INSERT INTO subscription_cancellation_tokens (configuration_id, token_hash) VALUES ($1, $2) ON CONFLICT (configuration_id, token_hash) DO NOTHING',
            [result.rows[0].id, tokens.cancellationTokenHash],
          );
        }
        replaced = true;
      }
      await client.query('COMMIT');
      return replaced;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  /** The caller hashes the bearer token before passing it to this repository. */
  async confirm(confirmationTokenHash: string): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const match = await client.query<{ email: string }>(
        "SELECT email FROM subscription_configurations WHERE status = 'pending' AND confirmation_token_hash = $1",
        [confirmationTokenHash],
      );
      const email = match.rows[0]?.email;
      if (!email) {
        await client.query('COMMIT');
        return false;
      }
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('gases.subscription.email:' || $1, 0))", [email]);
      const result = await client.query(
        `UPDATE subscription_configurations SET status = 'active', confirmed_at = clock_timestamp(),
           confirmation_token_hash = NULL, confirmation_expires_at = NULL
         WHERE email = $1 AND status = 'pending' AND confirmation_token_hash = $2
           AND confirmation_expires_at > clock_timestamp()
           AND NOT EXISTS (SELECT 1 FROM subscription_configurations WHERE email = $1 AND status = 'active')`,
        [email, confirmationTokenHash],
      );
      await client.query('COMMIT');
      return result.rowCount === 1;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  /** Fail closed if dispatch holds its lock or an in-flight reservation survives it. */
  async cancel(cancellationTokenHash: string): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const match = await client.query<{ email: string; id: string }>(
        `SELECT c.email, c.id FROM subscription_configurations c
         JOIN subscription_cancellation_tokens t ON t.configuration_id = c.id
         WHERE c.status IN ('pending', 'active') AND t.token_hash = $1`,
        [cancellationTokenHash],
      );
      const email = match.rows[0]?.email;
      let cancelled = false;
      if (email) {
        const lock = await client.query<{ locked: boolean }>(
          "SELECT pg_try_advisory_xact_lock(hashtextextended('gases.subscription.email:' || $1, 0)) AS locked", [email],
        );
        if (!lock.rows[0]?.locked) throw new CancellationUnavailableError();
        // A sender may have lost its session lock while SMTP remains in flight.
        // Its committed reservation remains a barrier for this address.
        const reservations = await client.query<{ pending: boolean }>(
          `SELECT EXISTS (SELECT 1 FROM alert_dispatch_attempts WHERE email = $1 AND status = 'reserved')
            OR EXISTS (SELECT 1 FROM subscription_mail_attempts WHERE email = $1 AND outcome = 'reserved') AS pending`,
          [email],
        );
        if (reservations.rows[0]?.pending !== false) throw new CancellationUnavailableError();
        const result = await client.query(
          `UPDATE subscription_configurations SET status = 'inactive', cancelled_at = clock_timestamp(),
             cancellation_token_hash = NULL, confirmation_token_hash = NULL, confirmation_expires_at = NULL
           WHERE id = $1 AND status IN ('pending', 'active')
             AND EXISTS (SELECT 1 FROM subscription_cancellation_tokens
               WHERE configuration_id = $1 AND token_hash = $2)`,
          [match.rows[0].id, cancellationTokenHash],
        );
        cancelled = result.rowCount === 1;
        if (cancelled) {
          await client.query('DELETE FROM subscription_cancellation_tokens WHERE configuration_id = $1', [match.rows[0].id]);
        }
      }
      await client.query('COMMIT');
      return cancelled;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
}
