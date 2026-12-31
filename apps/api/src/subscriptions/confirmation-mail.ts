import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { Pool, PoolClient } from 'pg';
import { SubscriptionConfigurationInput } from './configuration-repository';

export type ConfirmationOutcome = 'accepted' | 'rejected' | 'uncertain';
export interface ConfirmationTransport {
  send(message: { to: string; subject: string; text: string; html?: string }): Promise<ConfirmationOutcome>;
}

export interface ConfirmationTokens {
  confirmationTokenHash: string;
  cancellationTokenHash: string;
  confirmationExpiresAt: Date;
}

/**
 * Called inside the reservation transaction while the email lock is held.
 * Atomically check for an active configuration, replace pending preferences and
 * both token hashes, and return true; return false without mutation if active.
 * Never persist the raw tokens. Cancellation/activation and every mail sender
 * must acquire the same email advisory lock before checking or changing state.
 */
export type PreparePending = (
  client: PoolClient, configuration: SubscriptionConfigurationInput, tokens: ConfirmationTokens,
) => Promise<boolean>;

export interface ConfirmationReservation {
  /** Must durably commit the reservation before invoking send, and serialize
   * all senders and lifecycle changes for the normalized email until it returns.
   * A reserved or uncertain attempt for this address blocks without mutation.
   * If outcome persistence fails, leave the reservation unresolved. */
  reserveAndSend(
    configuration: SubscriptionConfigurationInput,
    tokens: ConfirmationTokens,
    send: () => Promise<ConfirmationOutcome>,
  ): Promise<void>;
}

const lockSql = "hashtextextended('gases.subscription.email:' || $1, 0)";

/** Run during controlled schema setup, before enabling this orchestration. */
export async function migrateConfirmationAttempts(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
  await client.query('BEGIN');
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('gases.subscription_mail_attempts.migrations', 0))");
  await client.query(`CREATE TABLE IF NOT EXISTS subscription_mail_attempts (
    id UUID PRIMARY KEY,
    email TEXT NOT NULL CHECK (email <> '' AND email = lower(btrim(email))),
    kind TEXT NOT NULL CHECK (kind IN ('confirmation', 'price', 'cancellation-request')),
    outcome TEXT NOT NULL CHECK (outcome IN ('reserved', 'accepted', 'rejected', 'uncertain')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    resolved_at TIMESTAMPTZ,
    CHECK ((outcome IN ('reserved', 'uncertain') AND resolved_at IS NULL)
      OR (outcome IN ('accepted', 'rejected') AND resolved_at IS NOT NULL))
  )`);
  await client.query(`ALTER TABLE subscription_mail_attempts
    DROP CONSTRAINT IF EXISTS subscription_mail_attempts_kind_check`);
  await client.query(`ALTER TABLE subscription_mail_attempts
    ADD CONSTRAINT subscription_mail_attempts_kind_check
    CHECK (kind IN ('confirmation', 'price', 'cancellation-request'))`);
  await client.query(`CREATE INDEX IF NOT EXISTS subscription_mail_attempts_blocking_email_idx
    ON subscription_mail_attempts (email) WHERE outcome IN ('reserved', 'uncertain')`);
  await client.query(`CREATE TABLE IF NOT EXISTS subscription_manual_attempt_details (
    attempt_id UUID PRIMARY KEY REFERENCES subscription_mail_attempts(id) ON DELETE CASCADE,
    configuration_id BIGINT NOT NULL REFERENCES subscription_configurations(id)
  )`);
  await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally { client.release(); }
}

/** All future price senders must use this same attempts table and email lock. */
export class PostgresConfirmationReservation implements ConfirmationReservation {
  constructor(private readonly pool: Pool, private readonly preparePending: PreparePending) {}

  async reserveAndSend(configuration: SubscriptionConfigurationInput, tokens: ConfirmationTokens,
    send: () => Promise<ConfirmationOutcome>): Promise<void> {
    const email = configuration.email.trim().toLowerCase();
    const client = await this.pool.connect();
    let locked = false;
    let transaction = false;
    let destroy = false;
    let connectionLost = false;
    const onError = () => { connectionLost = true; };
    client.on('error', onError);
    try {
      await client.query(`SELECT pg_advisory_lock(${lockSql})`, [email]);
      locked = true;
      await client.query('BEGIN');
      transaction = true;
      const blocked = await client.query(
        `SELECT 1 FROM subscription_mail_attempts WHERE email = $1 AND outcome IN ('reserved', 'uncertain') LIMIT 1`, [email],
      );
      if (blocked.rowCount !== 0 || !await this.preparePending(client, { ...configuration, email }, tokens)) {
        await client.query('COMMIT');
        transaction = false;
        return;
      }
      const id = randomUUID();
      await client.query("INSERT INTO subscription_mail_attempts (id, email, kind, outcome) VALUES ($1, $2, 'confirmation', 'reserved')", [id, email]);
      await client.query('COMMIT');
      transaction = false;
      if (connectionLost) throw new Error('Email lock connection was lost');
      let outcome: ConfirmationOutcome = 'uncertain';
      try {
        const result = await send();
        if (result === 'accepted' || result === 'rejected') outcome = result;
      } catch {
        // Any unclassified transport failure has uncertain SMTP acceptance.
      }
      if (connectionLost) throw new Error('Email lock connection was lost');
      const updated = await client.query(`UPDATE subscription_mail_attempts SET outcome = $2,
        resolved_at = CASE WHEN $2 IN ('accepted', 'rejected') THEN now() ELSE NULL END
        WHERE id = $1 AND outcome = 'reserved'`, [id, outcome]);
      if (updated.rowCount !== 1) throw new Error('Confirmation mail reservation was not resolved');
      if (outcome !== 'accepted') Logger.warn(`Confirmation mail ${outcome}; inspect durable state.`, 'SubscriptionMail');
    } catch (error) {
      if (transaction) {
        try { await client.query('ROLLBACK'); } catch { destroy = true; }
      }
      throw error;
    } finally {
      destroy ||= connectionLost;
      if (locked && !destroy) {
        try {
          const result = await client.query<{ unlocked: boolean }>(`SELECT pg_advisory_unlock(${lockSql}) AS unlocked`, [email]);
          if (!result.rows[0]?.unlocked) destroy = true;
        }
        catch { destroy = true; }
      }
      client.removeListener('error', onError);
      client.release(destroy);
    }
  }
}

function token(): string {
  return randomBytes(32).toString('base64url');
}

export function hashSubscriptionToken(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/** Base must not contain credentials, query or fragment; tokens stay in the fragment. */
function link(base: URL, route: string, value: string): string {
  const url = new URL(base);
  url.hash = `/${route}#token=${encodeURIComponent(value)}`;
  return url.toString();
}

export class ConfirmationMail {
  private readonly base: URL;

  constructor(private readonly reservation: ConfirmationReservation, private readonly transport: ConfirmationTransport,
    frontendBaseUrl: string, private readonly now: () => Date = () => new Date()) {
    this.base = new URL(frontendBaseUrl);
    if (this.base.username || this.base.password || this.base.search || this.base.hash ||
      (this.base.protocol !== 'https:' && !(process.env.NODE_ENV !== 'production' && this.base.protocol === 'http:' &&
        ['localhost', '127.0.0.1', '[::1]'].includes(this.base.hostname)))) {
      throw new Error('Invalid frontend base URL');
    }
  }

  /** Caller validates input, eligibility and rate limits before invoking this. */
  async submit(configuration: SubscriptionConfigurationInput): Promise<void> {
    const confirmation = token();
    const cancellation = token();
    const expires = new Date(this.now().getTime() + 24 * 60 * 60 * 1000);
    const email = configuration.email.trim().toLowerCase();
    const describe = (scope: NonNullable<SubscriptionConfigurationInput['national']>) =>
      scope.mode === 'threshold' ? `umbral ${scope.targetPrice} €/l` :
        scope.frequency === 'daily' ? 'resumen diario' : 'resumen semanal';
    const choices = [
      configuration.national ? `Nacional: ${describe(configuration.national)}.` : null,
      configuration.provincial ? `Provincia ${configuration.provincial.provinceId}: ${describe(configuration.provincial)}.` : null,
    ].filter(Boolean).join('\n');
    await this.reservation.reserveAndSend({ ...configuration, email }, {
      confirmationTokenHash: hashSubscriptionToken(confirmation),
      cancellationTokenHash: hashSubscriptionToken(cancellation),
      confirmationExpiresAt: expires,
    }, () => this.transport.send({
      to: email,
      subject: 'Confirma tu suscripción',
      text: `Preferencias solicitadas:\n${choices}\n\nPara confirmar tu suscripción, abre el enlace y confirma la acción:\n${link(this.base, 'confirmar', confirmation)}\n\nEl enlace de confirmación caduca en 24 horas.\n\nPara cancelar, abre el enlace y confirma la acción:\n${link(this.base, 'cancelar', cancellation)}\n\nLos precios corresponden a estaciones terrestres y no son presupuestos de entrega. La cobertura es limitada y puede no ser representativa.`,
    }));
  }
}
