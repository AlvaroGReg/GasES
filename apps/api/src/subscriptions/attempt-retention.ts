import { Pool } from 'pg';

/**
 * The permanent reservation and period ledgers are never pruned here.
 */
export async function pruneResolvedAttempts(pool: Pool): Promise<void> {
  const client = await pool.connect();
  let destroy = false;
  try {
    await client.query('BEGIN');
    await client.query(`DELETE FROM subscription_mail_attempts
      WHERE outcome IN ('accepted', 'rejected')
        AND resolved_at <= now() - interval '90 days'`);
    await client.query('COMMIT');
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { destroy = true; }
    throw error;
  } finally {
    client.release(destroy);
  }
}
