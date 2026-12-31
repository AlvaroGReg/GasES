import { randomBytes, randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { Pool } from 'pg';
import { ConfirmationOutcome, hashSubscriptionToken } from './confirmation-mail';
import { ReferencePreference } from './configuration-repository';
import { DuePeriod, PeriodicScope } from './periodic-store';
import { latestDuePeriod } from './periodic-schedule';

export interface GroupedReservation {
  snapshotIds: string[];
  scopes: PeriodicScope[];
  cancellationToken: string;
  preferences: { national: ReferencePreference | null; provincial: (ReferencePreference & { provinceId: string }) | null };
}

export type GroupedSendResult =
  | { status: 'skipped'; reason: 'blocked' | 'inactive' | 'not-due' }
  | { status: 'attempted'; outcome: ConfirmationOutcome; snapshotIds: string[]; scopes: PeriodicScope[] };

const emailLock = "hashtextextended('gases.subscription.email:' || $1, 0)";

/**
 * Coordinates already-qualified threshold events and proposed periodic periods.
 * Callers evaluate thresholds against the selected configuration and snapshots.
 * Requires the subscription, confirmation, dispatch and periodic migrations.
 */
export class PostgresGroupedStore {
  constructor(private readonly pool: Pool) {}

  async reserveAndSend(
    configuration: { id: string; email: string },
    snapshotIds: string[],
    periods: DuePeriod[],
    now: Date,
    send: (reservation: GroupedReservation) => Promise<ConfirmationOutcome>,
    manual = false,
  ): Promise<GroupedSendResult> {
    if (!Number.isFinite(now.getTime()) || !/^[1-9]\d*$/.test(configuration.id) ||
      snapshotIds.some(id => !/^[1-9]\d*$/.test(id)) ||
      new Set(snapshotIds).size !== snapshotIds.length ||
      new Set(periods.map(item => item.scope)).size !== periods.length ||
      periods.some(item => !['national', 'provincial'].includes(item.scope) ||
        !['daily', 'weekly'].includes(item.frequency) ||
        !/^\d{4}-\d{2}-\d{2}$/.test(item.period) ||
        !Number.isFinite(Date.parse(`${item.period}T00:00:00Z`)) ||
        new Date(`${item.period}T00:00:00Z`).toISOString().slice(0, 10) !== item.period)) {
      throw new Error('Invalid grouped reservation');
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
        `SELECT 1 FROM subscription_mail_attempts WHERE email = $1 AND outcome IN ('reserved', 'uncertain') LIMIT 1`, [email]);
      if (blocked.rowCount) {
        await client.query('COMMIT');
        transaction = false;
        return { status: 'skipped', reason: 'blocked' };
      }
      const active = await client.query<{
        national: ReferencePreference | null;
        provincial: (ReferencePreference & { provinceId: string }) | null;
        confirmed_at: Date;
      }>(`SELECT national, provincial, confirmed_at
          FROM subscription_configurations WHERE id = $1 AND email = $2
          AND status = 'active' AND confirmed_at IS NOT NULL FOR UPDATE`, [configuration.id, email]);
      const current = active.rows[0];
      if (!current) {
        await client.query('COMMIT');
        transaction = false;
        return { status: 'skipped', reason: 'inactive' };
      }
      const reservedSnapshots: string[] = [];
      if (!manual && (current.national?.mode === 'threshold' || current.provincial?.mode === 'threshold')) {
        // Lock events so completion cannot race the pending check before commit.
        const events = await client.query<{ snapshot_id: string }>(
          `SELECT e.snapshot_id::text FROM alert_dispatch_events e
           JOIN geoportal_snapshots s ON s.id = e.snapshot_id
           WHERE e.snapshot_id = ANY($1::bigint[]) AND e.status = 'pending'
             AND e.created_at <= $3::timestamptz AND e.created_at >= $3::timestamptz - interval '48 hours'
             AND $2::timestamptz < e.created_at AND $2::timestamptz < s.retrieved_at
           ORDER BY e.snapshot_id FOR UPDATE OF e`, [snapshotIds, current.confirmed_at, now]);
        for (const event of events.rows) {
          const claimed = await client.query(
            `INSERT INTO alert_dispatch_reservations (snapshot_id, configuration_id)
             VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING snapshot_id`, [event.snapshot_id, configuration.id]);
          if (claimed.rowCount) reservedSnapshots.push(event.snapshot_id);
        }
      }
      const scopes: PeriodicScope[] = [];
      for (const item of manual ? [] : periods) {
        const preference = current[item.scope];
        if (!preference || preference.mode !== 'periodic' || preference.frequency !== item.frequency) continue;
        const due = latestDuePeriod(current.confirmed_at, item.frequency, now);
        if (!due || due.toISOString().slice(0, 10) !== item.period) continue;
        const claimed = await client.query(
          `INSERT INTO subscription_periodic_periods (configuration_id, scope, last_attempted_period)
           VALUES ($1, $2, $3::date)
           ON CONFLICT (configuration_id, scope) DO UPDATE SET last_attempted_period = EXCLUDED.last_attempted_period
           WHERE subscription_periodic_periods.last_attempted_period < EXCLUDED.last_attempted_period
           RETURNING scope`, [configuration.id, item.scope, item.period]);
        if (claimed.rowCount) scopes.push(item.scope);
      }
      if (!manual && !reservedSnapshots.length && !scopes.length) {
        await client.query('COMMIT');
        transaction = false;
        return { status: 'skipped', reason: 'not-due' };
      }
      const cancellationToken = randomBytes(32).toString('base64url');
      const attemptId = randomUUID();
      await client.query('INSERT INTO subscription_cancellation_tokens (configuration_id, token_hash) VALUES ($1, $2)',
        [configuration.id, hashSubscriptionToken(cancellationToken)]);
      await client.query("INSERT INTO subscription_mail_attempts (id, email, kind, outcome) VALUES ($1, $2, 'price', 'reserved')",
        [attemptId, email]);
      if (manual) await client.query(`INSERT INTO subscription_manual_attempt_details (attempt_id, configuration_id)
        VALUES ($1, $2)`, [attemptId, configuration.id]);
      for (const snapshotId of reservedSnapshots) {
        await client.query(`INSERT INTO subscription_threshold_attempt_details (attempt_id, snapshot_id, configuration_id)
          VALUES ($1, $2, $3)`, [attemptId, snapshotId, configuration.id]);
      }
      for (const item of periods.filter(item => scopes.includes(item.scope))) {
        await client.query(`INSERT INTO subscription_periodic_attempt_details (attempt_id, configuration_id, scope, period)
          VALUES ($1, $2, $3, $4::date)`, [attemptId, configuration.id, item.scope, item.period]);
      }
      await client.query('COMMIT');
      transaction = false;
      if (connectionLost) throw new Error('Email lock connection was lost');
      let outcome: ConfirmationOutcome = 'uncertain';
      try {
        const result = await send({ cancellationToken, snapshotIds: reservedSnapshots, scopes,
          preferences: { national: current.national, provincial: current.provincial } });
        if (result === 'accepted' || result === 'rejected') outcome = result;
      } catch {
        // Acceptance is unknown; never automatically retry.
      }
      if (connectionLost) throw new Error('Email lock connection was lost');
      const updated = await client.query(`UPDATE subscription_mail_attempts SET outcome = $2,
        resolved_at = CASE WHEN $2 IN ('accepted', 'rejected') THEN now() ELSE NULL END
        WHERE id = $1 AND outcome = 'reserved'`, [attemptId, outcome]);
      if (updated.rowCount !== 1) throw new Error('Grouped mail reservation was not resolved');
      if (outcome !== 'accepted') Logger.warn(`Grouped mail ${outcome}; inspect durable state.`, 'SubscriptionMail');
      return { status: 'attempted', outcome, snapshotIds: reservedSnapshots, scopes };
    } catch (error) {
      if (transaction) {
        try { await client.query('ROLLBACK'); } catch { destroy = true; }
      }
      throw error;
    } finally {
      destroy ||= connectionLost;
      if (locked && !destroy) {
        try {
          const result = await client.query<{ unlocked: boolean }>(`SELECT pg_advisory_unlock(${emailLock}) AS unlocked`, [email]);
          if (!result.rows[0]?.unlocked) destroy = true;
        } catch { destroy = true; }
      }
      client.removeListener('error', onError);
      client.release(destroy);
    }
  }
}
