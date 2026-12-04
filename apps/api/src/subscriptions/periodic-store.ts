import { randomBytes, randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { Pool } from 'pg';
import { hashSubscriptionToken, ConfirmationOutcome } from './confirmation-mail';
import { ReferencePreference } from './configuration-repository';

export type PeriodicScope = 'national' | 'provincial';
export type PeriodicFrequency = 'daily' | 'weekly';

/** Period identities are UTC summary-run dates (YYYY-MM-DD), not send dates. */
export interface DuePeriod {
  scope: PeriodicScope;
  frequency: PeriodicFrequency;
  period: string;
}

export interface PeriodicConfiguration {
  id: string;
  email: string;
  confirmedAt: Date;
  national: ReferencePreference | null;
  provincial: (ReferencePreference & { provinceId: string }) | null;
  lastAttempted: Partial<Record<PeriodicScope, string>>;
}

export type PeriodicSendResult =
  | { status: 'skipped'; reason: 'blocked' | 'inactive' | 'not-due' }
  | { status: 'attempted'; outcome: ConfirmationOutcome; scopes: PeriodicScope[] };

const emailLock = "hashtextextended('gases.subscription.email:' || $1, 0)";
const schedulerLock = "hashtextextended('gases.subscription.periodic.scheduler.v1', 0)";

/** Run after the subscription and confirmation-attempt migrations. */
export async function migratePeriodicStore(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('gases.subscription.periodic.migrations', 0))");
    await client.query(`CREATE TABLE IF NOT EXISTS subscription_periodic_periods (
    configuration_id BIGINT NOT NULL REFERENCES subscription_configurations(id),
    scope TEXT NOT NULL CHECK (scope IN ('national', 'provincial')),
    last_attempted_period DATE NOT NULL,
    PRIMARY KEY (configuration_id, scope)
  )`);
    await client.query(`CREATE TABLE IF NOT EXISTS subscription_periodic_attempt_details (
      attempt_id UUID NOT NULL REFERENCES subscription_mail_attempts(id) ON DELETE CASCADE,
      configuration_id BIGINT NOT NULL REFERENCES subscription_configurations(id),
      scope TEXT NOT NULL CHECK (scope IN ('national', 'provincial')),
      period DATE NOT NULL,
      PRIMARY KEY (attempt_id, scope)
    )`);
    await client.query(`CREATE TABLE IF NOT EXISTS subscription_threshold_attempt_details (
      attempt_id UUID NOT NULL REFERENCES subscription_mail_attempts(id) ON DELETE CASCADE,
      snapshot_id BIGINT NOT NULL REFERENCES alert_dispatch_events(snapshot_id),
      configuration_id BIGINT NOT NULL REFERENCES subscription_configurations(id),
      PRIMARY KEY (attempt_id, snapshot_id, configuration_id)
    )`);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export class PostgresPeriodicStore {
  constructor(private readonly pool: Pool) {}

  /** A session lock spans the complete run, including sends. Null means another scheduler owns it. */
  async withSchedulerLock<T>(run: () => Promise<T>): Promise<T | null> {
    const client = await this.pool.connect();
    let locked = false;
    let destroy = false;
    let connectionLost = false;
    const onError = () => { connectionLost = true; };
    client.on('error', onError);
    try {
      const result = await client.query<{ locked: boolean }>(
        `SELECT pg_try_advisory_lock(${schedulerLock}) AS locked`,
      );
      locked = result.rows[0]?.locked === true;
      if (!locked) return null;
      const value = await run();
      if (connectionLost) throw new Error('Scheduler lock connection was lost');
      return value;
    } finally {
      destroy ||= connectionLost;
      if (locked && !destroy) {
        try {
          const result = await client.query<{ unlocked: boolean }>(
            `SELECT pg_advisory_unlock(${schedulerLock}) AS unlocked`,
          );
          if (!result.rows[0]?.unlocked) destroy = true;
        } catch { destroy = true; }
      }
      client.removeListener('error', onError);
      client.release(destroy);
    }
  }

  async listActiveConfigurations(): Promise<PeriodicConfiguration[]> {
    const result = await this.pool.query<{
      id: string; email: string; confirmed_at: Date;
      national: PeriodicConfiguration['national']; provincial: PeriodicConfiguration['provincial'];
      national_period: string | null; provincial_period: string | null;
    }>(`SELECT c.id, c.email, c.confirmed_at, c.national, c.provincial,
      to_char(n.last_attempted_period, 'YYYY-MM-DD') AS national_period,
      to_char(p.last_attempted_period, 'YYYY-MM-DD') AS provincial_period
      FROM subscription_configurations c
      LEFT JOIN subscription_periodic_periods n ON n.configuration_id = c.id AND n.scope = 'national'
      LEFT JOIN subscription_periodic_periods p ON p.configuration_id = c.id AND p.scope = 'provincial'
      WHERE c.status = 'active' AND (c.national->>'mode' = 'periodic' OR c.provincial->>'mode' = 'periodic')
      ORDER BY c.id`);
    return result.rows.map((row) => ({
      id: row.id, email: row.email, confirmedAt: row.confirmed_at,
      national: row.national, provincial: row.provincial,
      lastAttempted: {
        ...(row.national_period ? { national: row.national_period } : {}),
        ...(row.provincial_period ? { provincial: row.provincial_period } : {}),
      },
    }));
  }

  /**
   * The caller calculates the latest due period from confirmation and cadence.
   * Reserve all still-unattempted scopes together. The callback receives a fresh
   * cancellation bearer token and the scopes actually reserved; it must not log
   * or persist the token. Commit precedes sending, and the email lock remains
   * held until outcome persistence finishes.
   */
  async reserveAndSend(
    configuration: Pick<PeriodicConfiguration, 'id' | 'email'>,
    periods: DuePeriod[],
    send: (reservation: { cancellationToken: string; scopes: PeriodicScope[] }) => Promise<ConfirmationOutcome>,
  ): Promise<PeriodicSendResult> {
    if (new Set(periods.map((item) => item.scope)).size !== periods.length ||
      periods.some((item) => !['national', 'provincial'].includes(item.scope) ||
        !['daily', 'weekly'].includes(item.frequency) ||
        !/^\d{4}-\d{2}-\d{2}$/.test(item.period) ||
        !Number.isFinite(Date.parse(`${item.period}T00:00:00Z`)) ||
        new Date(`${item.period}T00:00:00Z`).toISOString().slice(0, 10) !== item.period)) {
      throw new Error('Invalid periodic summary periods');
    }
    const email = configuration.email.trim().toLowerCase();
    const client = await this.pool.connect();
    let locked = false;
    let transaction = false;
    let destroy = false;
    let connectionLost = false;
    const onError = () => { connectionLost = true; };
    client.on('error', onError);
    try {
      await client.query(`SELECT pg_advisory_lock(${emailLock})`, [email]);
      locked = true;
      await client.query('BEGIN');
      transaction = true;
      const blocked = await client.query(
        `SELECT 1 FROM subscription_mail_attempts WHERE email = $1 AND outcome IN ('reserved', 'uncertain')
         UNION ALL
         SELECT 1 FROM alert_dispatch_attempts WHERE email = $1 AND status IN ('reserved', 'uncertain') LIMIT 1`, [email],
      );
      if (blocked.rowCount !== 0) {
        await client.query('COMMIT');
        transaction = false;
        return { status: 'skipped', reason: 'blocked' };
      }
      const active = await client.query<{
        national: PeriodicConfiguration['national']; provincial: PeriodicConfiguration['provincial'];
      }>(`SELECT national, provincial FROM subscription_configurations
          WHERE id = $1 AND email = $2 AND status = 'active' FOR UPDATE`, [configuration.id, email]);
      if (!active.rows[0]) {
        await client.query('COMMIT');
        transaction = false;
        return { status: 'skipped', reason: 'inactive' };
      }
      const reserved: PeriodicScope[] = [];
      for (const item of periods) {
        const preference = active.rows[0][item.scope];
        if (!preference || preference.mode !== 'periodic' || preference.frequency !== item.frequency) continue;
        const updated = await client.query(`INSERT INTO subscription_periodic_periods
          (configuration_id, scope, last_attempted_period) VALUES ($1, $2, $3::date)
          ON CONFLICT (configuration_id, scope) DO UPDATE SET last_attempted_period = EXCLUDED.last_attempted_period
          WHERE subscription_periodic_periods.last_attempted_period < EXCLUDED.last_attempted_period
          RETURNING scope`, [configuration.id, item.scope, item.period]);
        if (updated.rowCount === 1) reserved.push(item.scope);
      }
      if (reserved.length === 0) {
        await client.query('COMMIT');
        transaction = false;
        return { status: 'skipped', reason: 'not-due' };
      }
      const cancellationToken = randomBytes(32).toString('base64url');
      const id = randomUUID();
      await client.query('INSERT INTO subscription_cancellation_tokens (configuration_id, token_hash) VALUES ($1, $2)',
        [configuration.id, hashSubscriptionToken(cancellationToken)]);
      await client.query("INSERT INTO subscription_mail_attempts (id, email, kind, outcome) VALUES ($1, $2, 'price', 'reserved')", [id, email]);
      for (const item of periods.filter((item) => reserved.includes(item.scope))) {
        await client.query(`INSERT INTO subscription_periodic_attempt_details
          (attempt_id, configuration_id, scope, period) VALUES ($1, $2, $3, $4::date)`,
        [id, configuration.id, item.scope, item.period]);
      }
      await client.query('COMMIT');
      transaction = false;
      if (connectionLost) throw new Error('Email lock connection was lost');
      let outcome: ConfirmationOutcome = 'uncertain';
      try {
        const result = await send({ cancellationToken, scopes: reserved });
        if (result === 'accepted' || result === 'rejected') outcome = result;
      } catch {
        // A thrown transport error does not establish non-acceptance.
      }
      if (connectionLost) throw new Error('Email lock connection was lost');
      const updated = await client.query(`UPDATE subscription_mail_attempts SET outcome = $2,
        resolved_at = CASE WHEN $2 IN ('accepted', 'rejected') THEN now() ELSE NULL END
        WHERE id = $1 AND outcome = 'reserved'`, [id, outcome]);
      if (updated.rowCount !== 1) throw new Error('Summary mail reservation was not resolved');
      if (outcome !== 'accepted') Logger.warn(`Summary mail ${outcome}; inspect durable state.`, 'SubscriptionMail');
      return { status: 'attempted', outcome, scopes: reserved };
    } catch (error) {
      if (transaction) {
        try { await client.query('ROLLBACK'); } catch { destroy = true; }
      }
      throw error;
    } finally {
      destroy ||= connectionLost;
      if (locked && !destroy) {
        try {
          const result = await client.query<{ unlocked: boolean }>(
            `SELECT pg_advisory_unlock(${emailLock}) AS unlocked`, [email],
          );
          if (!result.rows[0]?.unlocked) destroy = true;
        } catch { destroy = true; }
      }
      client.removeListener('error', onError);
      client.release(destroy);
    }
  }
}
