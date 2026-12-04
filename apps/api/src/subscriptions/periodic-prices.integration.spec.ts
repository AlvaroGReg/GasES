import { strict as assert } from 'node:assert';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import { PriceDataService } from '../price-data.service';

test('summary keeps stale reference after failed ingestion and does not fabricate dates', {
  skip: !process.env.TEST_DATABASE_URL,
}, async () => {
  const schema = `periodic_prices_${randomBytes(8).toString('hex')}`;
  const admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const original = process.env.DATABASE_URL;
  let prices: PriceDataService | undefined;
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    const url = new URL(process.env.TEST_DATABASE_URL!);
    url.searchParams.set('options', `-c search_path=${schema}`);
    process.env.DATABASE_URL = url.toString();
    const db = new Pool({ connectionString: url.toString() });
    try {
      await db.query(`CREATE TABLE geoportal_snapshots (
        id bigint PRIMARY KEY, source_date text, retrieved_at timestamptz, payload jsonb);
        CREATE TABLE station_observations (snapshot_id bigint, province_id text, province text, price numeric);
        INSERT INTO geoportal_snapshots VALUES
          (1, '01/10/2026 12:00:00', '2026-10-01T12:00:00Z', '{"ResultadoConsulta":"OK"}'),
          (2, '30/11/2026 12:00:00', '2026-11-30T12:00:00Z', '{"ResultadoConsulta":"ERROR"}');
        INSERT INTO station_observations VALUES (1, '01', 'Test', 1.2), (2, '01', 'Test', 9);`);
      prices = new PriceDataService();
      const result = await prices.latestForSummary(new Date('2026-12-01T00:00:00Z'));
      assert.equal(result.national?.price, 1.2);
      assert.equal(result.national?.dataDateTo, '2026-10-01');
      assert.equal(result.provinces[0].sourceDate, '01/10/2026 12:00:00');
    } finally {
      await db.end();
    }
  } finally {
    await prices?.onModuleDestroy();
    if (original === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = original;
    await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
    await admin.end();
  }
});
