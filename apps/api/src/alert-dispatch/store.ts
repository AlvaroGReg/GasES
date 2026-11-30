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
      let destroy = this.connectionLost;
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
      this.acquiring = false;
    }
  }

  async nextEvent(): Promise<DispatchEvent | null> {
    const result = await this.db().query<{ snapshot_id: string }>(
      "SELECT snapshot_id::text FROM alert_dispatch_events WHERE status = 'pending' ORDER BY created_at, snapshot_id LIMIT 1",
    );
    const row = result.rows[0];
    return row ? { snapshotId: row.snapshot_id } : null;
  }

  async reserve(snapshotId: string, message: NotificationMessage, now: Date): Promise<string | null> {
    const result = await this.db().query<{ id: string }>(
      `INSERT INTO alert_dispatch_attempts (snapshot_id, email, message, status, created_at)
       SELECT $1, $2, $3::jsonb, 'reserved', $4
       WHERE NOT EXISTS (
         SELECT 1 FROM alert_dispatch_attempts
         WHERE email = $2 AND (
           status IN ('reserved', 'uncertain') OR
           (status = 'accepted' AND finished_at > $4::timestamptz - interval '7 days')
         )
       )
       ON CONFLICT DO NOTHING RETURNING id::text`,
      [snapshotId, message.email, JSON.stringify(message), now],
    );
    return result.rows[0]?.id ?? null;
  }

  async finishAttempt(id: string, outcome: 'accepted' | 'rejected' | 'uncertain', now: Date): Promise<void> {
    await this.db().query(
      "UPDATE alert_dispatch_attempts SET status = $2, finished_at = $3 WHERE id = $1 AND status = 'reserved'",
      [id, outcome, now],
    );
  }

  async finishEvent(snapshotId: string, status: 'complete' | 'expired'): Promise<void> {
    await this.db().query(
      "UPDATE alert_dispatch_events SET status = $2, finished_at = now() WHERE snapshot_id = $1 AND status = 'pending'",
      [snapshotId, status],
    );
  }
}
