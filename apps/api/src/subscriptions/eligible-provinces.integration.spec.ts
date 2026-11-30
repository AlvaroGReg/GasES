import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { Pool } from 'pg';
import { getEligibleProvinces } from './eligible-provinces';

test('PostgreSQL selects the latest valid snapshot before applying eligibility', {
  skip: !process.env.TEST_DATABASE_URL,
}, async () => {
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`
      CREATE TEMP TABLE geoportal_snapshots (
        id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        retrieved_at TIMESTAMPTZ NOT NULL, source_date TEXT, payload JSONB NOT NULL
      ) ON COMMIT DROP;
      CREATE TEMP TABLE station_observations (
        snapshot_id BIGINT NOT NULL, province_id TEXT, province TEXT, price NUMERIC
      ) ON COMMIT DROP
    `);
    async function insert(date: string, provinceId: string, prices: Array<number | null>,
      retrievedAt = '2026-11-30T12:00:00Z', result = 'OK') {
      const snapshot = await client.query<{ id: string }>(
        `INSERT INTO geoportal_snapshots (retrieved_at, source_date, payload)
         VALUES ($1, $2, jsonb_build_object('ResultadoConsulta', $3::text)) RETURNING id`,
        [retrievedAt, date, result],
      );
      for (const price of prices) {
        await client.query(
          'INSERT INTO station_observations VALUES ($1, $2, $3, $4)',
          [snapshot.rows[0].id, provinceId, `Province ${provinceId}`, price],
        );
      }
    }
    await insert('01/11/2026 12:00:00', '01', [1, 2, 0, null]);
    await insert('31/10/2026 12:00:00', '02', [1]);
    await insert('30/11/2026 12:00:00', '03', [1]);
    await insert('01/12/2026 12:00:00', '03', [2]);
    await insert('30/11/2026 00:00:00', '04', [1, 2], '2026-12-01T12:00:00Z');
    await insert('30/11/2026 12:00:00', '04', [1], '2026-11-30T12:00:00Z');
    await insert('30/11/2026 12:00:00', '05', [0, null]);
    await insert('30/11/2026 12:00:00', '06', [1], undefined, 'ERROR');
    await insert('31/02/2026 12:00:00', '07', [1]);
    const result = await getEligibleProvinces(client, () => new Date('2026-11-30T23:59:59Z'));
    assert.deepEqual(result.provinces, [
      { provinceId: '01', province: 'Province 01', sourceDate: '01/11/2026 12:00:00', observationCount: 2 },
      { provinceId: '04', province: 'Province 04', sourceDate: '30/11/2026 12:00:00', observationCount: 1 },
    ]);
  } finally {
    try {
      await client.query('ROLLBACK');
    } finally {
      client.release();
      await pool.end();
    }
  }
});
