import { Pool, PoolClient } from 'pg';
import { DispatchEvent } from './contracts';

export interface DispatchStore {
  withExclusiveLock(work: () => Promise<void>): Promise<boolean>;
  nextEvent(): Promise<DispatchEvent | null>;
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

  async nextEvent(): Promise<(DispatchEvent & { createdAt: Date; retrievedAt: Date }) | null> {
    const result = await this.db().query<{ snapshot_id: string; created_at: Date; retrieved_at: Date }>(
      `SELECT e.snapshot_id::text, e.created_at, s.retrieved_at
       FROM alert_dispatch_events e JOIN geoportal_snapshots s ON s.id = e.snapshot_id
       WHERE e.status = 'pending' ORDER BY e.created_at, e.snapshot_id LIMIT 1`,
    );
    const row = result.rows[0];
    return row ? { snapshotId: row.snapshot_id, createdAt: row.created_at, retrievedAt: row.retrieved_at } : null;
  }

  async finishEvent(snapshotId: string, status: 'complete' | 'expired'): Promise<void> {
    await this.db().query(
      "UPDATE alert_dispatch_events SET status = $2, finished_at = now() WHERE snapshot_id = $1 AND status = 'pending'",
      [snapshotId, status],
    );
  }
}
