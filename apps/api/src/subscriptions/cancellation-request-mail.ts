import { randomBytes, randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { Pool } from 'pg';
import { ConfirmationOutcome, ConfirmationTransport, hashSubscriptionToken } from './confirmation-mail';

const emailLock = "hashtextextended('gases.subscription.email:' || $1, 0)";

export class CancellationRequestMail {
  private readonly base: URL;

  constructor(
    private readonly pool: Pool,
    private readonly transport: ConfirmationTransport,
    frontendBaseUrl: string,
  ) {
    this.base = new URL(frontendBaseUrl);
    if (this.base.username || this.base.password || this.base.search || this.base.hash ||
      (this.base.protocol !== 'https:' && !(process.env.NODE_ENV !== 'production' &&
        this.base.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(this.base.hostname)))) {
      throw new Error('Invalid frontend base URL');
    }
  }

  async submit(normalizedEmail: string): Promise<void> {
    const email = normalizedEmail.trim().toLowerCase();
    const client = await this.pool.connect();
    let locked = false;
    let destroy = false;
    let connectionLost = false;
    const onError = () => { connectionLost = true; };
    client.on('error', onError);
    try {
      await client.query(`SELECT pg_advisory_lock(${emailLock})`, [email]);
      locked = true;
      await client.query('BEGIN');
      const state = await client.query<{ id: string }>(
        `SELECT id FROM subscription_configurations WHERE email = $1 AND status IN ('active', 'pending') FOR UPDATE`,
        [email],
      );
      if (!state.rows[0]) {
        await client.query('COMMIT');
        return;
      }
      const blocked = await client.query(
        `SELECT 1 FROM subscription_mail_attempts WHERE email = $1 AND outcome IN ('reserved', 'uncertain') LIMIT 1`, [email],
      );
      if (blocked.rowCount) {
        await client.query('COMMIT');
        return;
      }
      const bearer = randomBytes(32).toString('base64url');
      const tokenHash = hashSubscriptionToken(bearer);
      const attemptId = randomUUID();
      await client.query(
        `INSERT INTO subscription_cancellation_tokens (configuration_id, token_hash) VALUES ($1, $2)`,
        [state.rows[0].id, tokenHash],
      );
      await client.query(
        `INSERT INTO subscription_mail_attempts (id, email, kind, outcome) VALUES ($1, $2, 'cancellation-request', 'reserved')`,
        [attemptId, email],
      );
      await client.query('COMMIT');
      if (connectionLost) throw new Error('Email lock connection was lost');

      const url = new URL(this.base);
      url.hash = `/cancelar#token=${encodeURIComponent(bearer)}`;
      let outcome: ConfirmationOutcome = 'uncertain';
      try {
        const sent = await this.transport.send({
          to: email,
          subject: 'Solicitud para cancelar la suscripción',
          text: `Has solicitado un enlace para cancelar tu configuración de alertas.\n\nLa solicitud y la apertura de este enlace no cancelan nada. Para cancelar toda la configuración, abre el enlace y pulsa el botón de confirmación:\n${url.toString()}\n\nSi no has solicitado este enlace, puedes ignorar este mensaje.`,
        });
        if (sent === 'accepted' || sent === 'rejected') outcome = sent;
      } catch {
        // Any unclassified provider failure is uncertain and blocks further sends.
      }
      if (connectionLost) throw new Error('Email lock connection was lost');
      const updated = await client.query(
        `UPDATE subscription_mail_attempts SET outcome = $2,
          resolved_at = CASE WHEN $2 IN ('accepted', 'rejected') THEN now() ELSE NULL END
         WHERE id = $1 AND outcome = 'reserved'`, [attemptId, outcome],
      );
      if (updated.rowCount !== 1) throw new Error('Cancellation mail reservation was not resolved');
      if (outcome !== 'accepted') Logger.warn(`Cancellation-request mail ${outcome}; inspect durable state.`, 'SubscriptionMail');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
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
