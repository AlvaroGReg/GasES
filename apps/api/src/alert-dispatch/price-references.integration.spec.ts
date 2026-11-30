import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { Pool } from 'pg';
import { PostgresPriceReferences } from './price-references';

// Optional: use a dedicated disposable database, never DATABASE_URL.
test('PostgreSQL calculates references for the exact snapshot, including retained history', {
  skip: !process.env.TEST_DATABASE_URL,
}, async () => {
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Temporary tables shadow real tables and are confined to this connection.
    await client.query(`
      CREATE TEMP TABLE geoportal_snapshots (
        id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        retrieved_at TIMESTAMPTZ NOT NULL,
        source_date TEXT,
        payload JSONB NOT NULL
      ) ON COMMIT DROP;
      CREATE TEMP TABLE station_observations (
        snapshot_id BIGINT NOT NULL,
        province_id TEXT,
        price NUMERIC
      ) ON COMMIT DROP
    `);

    async function snapshot(
      dayOffset: number,
      hourOffset: number,
      prices: Array<[string | null, number | null]>,
      options: { historical?: boolean; result?: string } = {},
    ): Promise<{ id: string; sourceDate: string }> {
      const inserted = await client.query<{ id: string; source_date: string }>(`
        INSERT INTO geoportal_snapshots (retrieved_at, source_date, payload)
        VALUES (
          CURRENT_TIMESTAMP + $1::INTEGER * INTERVAL '1 hour',
          to_char(CURRENT_DATE + $2::INTEGER, 'DD/MM/YYYY') ||
            CASE WHEN $3::BOOLEAN THEN ' 00:00:00' ELSE ' 12:00:00' END,
          jsonb_build_object('ResultadoConsulta', $4::TEXT)
        )
        RETURNING id, source_date
      `, [hourOffset, dayOffset, options.historical ?? false, options.result ?? 'OK']);
      const { id, source_date: sourceDate } = inserted.rows[0];
      for (const [province, price] of prices) {
        await client.query(
          'INSERT INTO station_observations (snapshot_id, province_id, price) VALUES ($1, $2, $3)',
          [id, province, price],
        );
      }
      return { id, sourceDate };
    }

    // Historical data is retained per province; stale data is excluded nationally.
    const stale = await snapshot(-90, -10, [['03', 0.5]], { historical: true });
    const history = await snapshot(-2, -9, [['02', 2]], { historical: true });
    await snapshot(-1, -8, [['01', 5]], { historical: true });
    const event = await snapshot(-1, -7, [
      ['01', 1], ['01', 1.2], ['01', 1.4],
      ['01', 0], ['01', -1], ['01', null], [null, 10],
    ]);
    // Failed and later snapshots must not leak into a delayed event's references.
    await snapshot(0, -6, [['02', 0.1]], { result: 'ERROR' });
    const later = await snapshot(0, -5, [['01', 9], ['02', 8]]);
    const adapter = new PostgresPriceReferences(client);

    const delayed = await adapter.references({ snapshotId: event.id });
    assert.equal(delayed.provinces['01']?.price, 1.2);
    assert.equal(delayed.provinces['01']?.observationCount, 3);
    assert.equal(delayed.provinces['01']?.provinceCount, 1);
    assert.equal(delayed.provinces['01']?.sourceDate, event.sourceDate);
    assert.equal(delayed.provinces['02']?.price, 2);
    assert.equal(delayed.provinces['02']?.observationCount, 1);
    assert.equal(delayed.provinces['02']?.sourceDate, history.sourceDate);
    assert.equal(delayed.provinces['03']?.price, 0.5);
    assert.equal(delayed.provinces['03']?.sourceDate, stale.sourceDate);
    assert.deepEqual(delayed.updatedProvinceIds, ['01']);
    assert.equal(delayed.national?.price, 1.6);
    assert.equal(delayed.national?.provinceCount, 2);
    assert.equal(delayed.national?.observationCount, 4);
    const isoDay = (value: string) => `${value.slice(6, 10)}-${value.slice(3, 5)}-${value.slice(0, 2)}`;
    assert.equal(delayed.national?.dataDateFrom, isoDay(history.sourceDate));
    assert.equal(delayed.national?.dataDateTo, isoDay(event.sourceDate));
    assert.equal(delayed.national?.retrievedAtFrom, delayed.provinces['02']?.retrievedAt);
    assert.equal(delayed.national?.retrievedAtTo, delayed.provinces['01']?.retrievedAt);
    assert.equal(delayed.national?.sourceDate, history.sourceDate);
    assert.equal(delayed.nationalUpdated, true);

    const current = await adapter.references({ snapshotId: later.id });
    assert.equal(current.provinces['01']?.price, 9);
    assert.equal(current.provinces['02']?.price, 8);
    assert.equal(current.provinces['03']?.price, 0.5);
    assert.deepEqual(current.updatedProvinceIds, ['01', '02']);
    assert.equal(current.national?.price, 8.5);
    assert.equal(current.national?.provinceCount, 2);
    assert.equal(current.national?.observationCount, 2);
    assert.equal(current.national?.dataDateFrom, current.national?.dataDateTo);
    assert.equal(current.national?.retrievedAtFrom, current.national?.retrievedAtTo);
    assert.equal(current.nationalUpdated, true);

    // A failed source response contributes no updated reference.
    const failed = await snapshot(0, -4, [['01', 0.01]], { result: 'ERROR' });
    const retained = await adapter.references({ snapshotId: failed.id });
    assert.deepEqual(retained.updatedProvinceIds, []);
    assert.equal(retained.nationalUpdated, false);
    assert.equal(retained.national?.price, 8.5);
  } finally {
    try {
      await client.query('ROLLBACK');
    } finally {
      client.release();
      await pool.end();
    }
  }
});
