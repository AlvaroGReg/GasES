import { Pool, PoolClient } from 'pg';
import { DispatchEvent, NotificationMessage } from './contracts';

export interface DispatchStore {
  withExclusiveLock(work: () => Promise<void>): Promise<boolean>;
  nextEvent(): Promise<DispatchEvent | null>;
  reserve(snapshotId: string, message: NotificationMessage, now: Date): Promise<string | null>;
  finishAttempt(id: string, outcome: 'accepted' | 'rejected' | 'uncertain', now: Date): Promise<void>;
  finishEvent(snapshotId: string, status: 'complete' | 'expired'): Promise<void>;
}

// One global session lock serializes all dispatchers, including during SMTP.
// Use a dedicated pool connection for the whole run.
export class PostgresDispatchStore implements DispatchStore {
  private client: PoolClient | null = null;
  private acquiring = false;
  private connectionLost = false;
  private lockedEmail: string | null = null;
  constructor(private readonly pool: Pool) {}

  private db(): PoolClient {
    if (!this.client || this.connectionLost) throw new Error('Dispatch requires a live exclusive lock');
    return this.client;
  }

  async withExclusiveLock(work: () => Promise<void>): Promise<boolean> {
    if (this.acquiring) return false;
    this.acquiring = true;
    let client: PoolClient;
    try {
      client = await this.pool.connect();
    } catch (error) {
      this.acquiring = false;
      throw error;
    }
    let locked = false;
    this.connectionLost = false;
    const onError = () => { this.connectionLost = true; };
    client.on('error', onError);
    try {
      const result = await client.query<{ locked: boolean }>(
        "SELECT pg_try_advisory_lock(hashtextextended('gases-alert-dispatch-v1', 0)) AS locked",
      );
      locked = result.rows[0].locked;
      if (!locked) return false;
      this.client = client;
      await work();
      if (this.connectionLost) throw new Error('Dispatch lock connection was lost');
      return true;
    } finally {
      this.client = null;
      // Destroy the connection on unlock failure so its session lock cannot leak.
      let destroy = this.connectionLost || this.lockedEmail !== null;
      if (locked && !destroy) {
        try {
          const result = await client.query<{ unlocked: boolean }>("SELECT pg_advisory_unlock(hashtextextended('gases-alert-dispatch-v1', 0)) AS unlocked");
          if (!result.rows[0]?.unlocked) destroy = true;
        } catch {
          destroy = true;
        }
      }
      client.removeListener('error', onError);
      client.release(destroy);
      this.lockedEmail = null;
      this.acquiring = false;
    }
  }

  async nextEvent(): Promise<(DispatchEvent & { createdAt: Date; retrievedAt: Date }) | null> {
    const result = await this.db().query<{ snapshot_id: string; created_at: Date; retrieved_at: Date }>(
      `SELECT e.snapshot_id::text, e.created_at, s.retrieved_at
       FROM alert_dispatch_events e JOIN geoportal_snapshots s ON s.id = e.snapshot_id
       WHERE e.status = 'pending' ORDER BY e.created_at, e.snapshot_id LIMIT 1`,
    );
    const row = result.rows[0];
    return row ? { snapshotId: row.snapshot_id, createdAt: row.created_at, retrievedAt: row.retrieved_at } : null;
  }

  async reserve(snapshotId: string, message: NotificationMessage, now: Date): Promise<string | null> {
    if (this.lockedEmail !== null) return null;
    const configurationId = message.alerts[0]?.subscriptionId;
    if (!configurationId || !/^[1-9][0-9]*$/.test(configurationId)
      || message.alerts.some(alert => alert.subscriptionId !== configurationId)) return null;
    await this.db().query("SELECT pg_advisory_lock(hashtextextended('gases.subscription.email:' || $1, 0))", [message.email]);
    this.lockedEmail = message.email;
    try {
    const result = await this.db().query<{ id: string }>(
      `WITH claimed AS (
         INSERT INTO alert_dispatch_reservations (snapshot_id, configuration_id)
         SELECT e.snapshot_id, c.id
         FROM alert_dispatch_events e
         JOIN geoportal_snapshots s ON s.id = e.snapshot_id
         JOIN subscription_configurations c ON c.id = $5::bigint
         WHERE e.snapshot_id = $1 AND e.status = 'pending'
           AND c.email = $2 AND c.status = 'active'
           AND c.confirmed_at < e.created_at AND c.confirmed_at < s.retrieved_at
            AND NOT EXISTS (
              SELECT 1 FROM alert_dispatch_attempts a
              WHERE a.email = $2 AND a.status IN ('reserved', 'uncertain')
            )
            AND NOT EXISTS (
              SELECT 1 FROM subscription_mail_attempts a
              WHERE a.email = $2 AND a.outcome IN ('reserved', 'uncertain')
            )
         ON CONFLICT DO NOTHING RETURNING snapshot_id
       )
       INSERT INTO alert_dispatch_attempts (snapshot_id, email, message, status, created_at)
       SELECT snapshot_id, $2, $3::jsonb, 'reserved', $4 FROM claimed
       RETURNING id::text`,
      [snapshotId, message.email, JSON.stringify(message), now, configurationId],
    );
    const id = result.rows[0]?.id ?? null;
    if (id === null) await this.unlockEmail();
    return id;
    } catch (error) {
      await this.unlockEmail();
      throw error;
    }
  }

  private async unlockEmail(): Promise<void> {
    if (this.lockedEmail === null) return;
    const result = await this.db().query<{ unlocked: boolean }>(
      "SELECT pg_advisory_unlock(hashtextextended('gases.subscription.email:' || $1, 0)) AS unlocked", [this.lockedEmail],
    );
    if (!result.rows[0]?.unlocked) throw new Error('Failed to release email lock');
    this.lockedEmail = null;
  }

  async finishAttempt(id: string, outcome: 'accepted' | 'rejected' | 'uncertain', now: Date): Promise<void> {
    await this.db().query(
      "UPDATE alert_dispatch_attempts SET status = $2, finished_at = $3 WHERE id = $1 AND status = 'reserved'",
      [id, outcome, now],
    );
    await this.unlockEmail();
  }

  async finishEvent(snapshotId: string, status: 'complete' | 'expired'): Promise<void> {
    await this.db().query(
      "UPDATE alert_dispatch_events SET status = $2, finished_at = now() WHERE snapshot_id = $1 AND status = 'pending'",
      [snapshotId, status],
    );
  }
}
