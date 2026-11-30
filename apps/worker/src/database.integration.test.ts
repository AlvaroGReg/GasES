import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { Pool } from 'pg';
import { ensureDatabaseSchema, persistGeoportalDataset } from '@gases/database';

// Run only against a disposable, dedicated database.
test('PostgreSQL persists valid prices and migrates old non-positive values', {
  skip: !process.env.TEST_DATABASE_URL,
}, async () => {
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  try {
    await ensureDatabaseSchema(pool);
    const dataset = { ListaEESSPrecio: [
      { PrecioProducto: '-1', IDProvincia: '01' },
      { PrecioProducto: '1,25', IDProvincia: '01' },
    ] };
    await persistGeoportalDataset(pool, new Date(), '30/11/2026 12:00:00', 'test', dataset);
    const snapshot = await pool.query('SELECT max(id) AS id FROM geoportal_snapshots');
    const id = snapshot.rows[0].id;
    await pool.query('UPDATE station_observations SET price = 0 WHERE snapshot_id = $1 AND price IS NULL', [id]);
    await ensureDatabaseSchema(pool);
    const observations = await pool.query('SELECT price FROM station_observations WHERE snapshot_id = $1 ORDER BY id', [id]);
    assert.deepEqual(observations.rows.map((row) => row.price), [null, '1.25']);
    const raw = await pool.query('SELECT payload FROM geoportal_snapshots WHERE id = $1', [id]);
    assert.deepEqual(raw.rows[0].payload, dataset);
    const backfillEvents = await pool.query('SELECT snapshot_id FROM alert_dispatch_events WHERE snapshot_id = $1', [id]);
    assert.equal(backfillEvents.rowCount, 0);
    await persistGeoportalDataset(pool, new Date(), '30/11/2026 12:00:00', 'live', dataset,
      { signalLiveIngestion: true });
    const liveEvent = await pool.query(
      "SELECT e.status FROM alert_dispatch_events e JOIN geoportal_snapshots s ON s.id = e.snapshot_id WHERE s.source_url = 'live' ORDER BY s.id DESC LIMIT 1",
    );
    assert.equal(liveEvent.rows[0].status, 'pending');
  } finally {
    await pool.end();
  }
});
