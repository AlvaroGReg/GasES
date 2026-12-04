import { Pool } from 'pg';

/**
 * The permanent reservation and period ledgers are never pruned here. Legacy
 * dispatch rows without a verifiable ledger entry remain as deduplication keys.
 */
export async function pruneResolvedAttempts(pool: Pool): Promise<void> {
  const client = await pool.connect();
  let destroy = false;
  try {
    await client.query('BEGIN');
    await client.query(`DELETE FROM subscription_mail_attempts
      WHERE outcome IN ('accepted', 'rejected')
        AND resolved_at <= now() - interval '90 days'`);
    await client.query(`DELETE FROM alert_dispatch_attempts a
      WHERE a.status IN ('accepted', 'rejected')
        AND a.finished_at <= now() - interval '90 days'
        AND CASE WHEN jsonb_typeof(a.message->'alerts') = 'array'
          THEN jsonb_array_length(a.message->'alerts') > 0
            AND NOT EXISTS (
              SELECT 1 FROM jsonb_array_elements(a.message->'alerts') item
              WHERE NOT EXISTS (
                SELECT 1 FROM alert_dispatch_reservations r
                WHERE r.snapshot_id = a.snapshot_id
                  AND r.configuration_id::text = item->>'subscriptionId'
              )
            )
          ELSE false END`);
    await client.query('COMMIT');
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { destroy = true; }
    throw error;
  } finally {
    client.release(destroy);
  }
}
