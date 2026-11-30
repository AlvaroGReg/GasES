import { AlertSnapshot, DispatchEvent, PriceReference } from './contracts';

// Keep the parsing, valid-price filter and selection order aligned with
// price-data.service.ts. This query deliberately never calls latest().
const REFERENCES_SQL = `
  WITH event AS (
    SELECT id, retrieved_at, (retrieved_at AT TIME ZONE 'UTC')::date AS event_date
    FROM geoportal_snapshots WHERE id = $1::BIGINT
  ),
  snapshot_dates AS (
    SELECT s.id, s.source_date, s.retrieved_at,
      CASE
        WHEN s.source_date ~ '^\\d{2}[-/]\\d{2}[-/]\\d{4}'
          AND pg_input_is_valid(
            substring(s.source_date FROM 7 FOR 4) || '-' ||
            substring(s.source_date FROM 4 FOR 2) || '-' ||
            substring(s.source_date FROM 1 FOR 2), 'date')
          THEN (substring(s.source_date FROM 7 FOR 4) || '-' ||
                substring(s.source_date FROM 4 FOR 2) || '-' ||
                substring(s.source_date FROM 1 FOR 2))::date
        WHEN s.source_date ~ '^\\d{4}-\\d{2}-\\d{2}'
          AND pg_input_is_valid(substring(s.source_date FROM 1 FOR 10), 'date')
          THEN substring(s.source_date FROM 1 FOR 10)::date
        ELSE NULL
      END AS data_date
    FROM geoportal_snapshots s CROSS JOIN event e
    WHERE s.payload->>'ResultadoConsulta' = 'OK'
      AND (s.retrieved_at, s.id) <= (e.retrieved_at, e.id)
  ),
  province_snapshots AS (
    SELECT d.id, d.source_date, d.retrieved_at, d.data_date, o.province_id,
           AVG(o.price) AS price, COUNT(*)::INTEGER AS observation_count,
           BOOL_OR(d.source_date ~ '00:00:00$') AS historical_snapshot
    FROM snapshot_dates d
    JOIN station_observations o ON o.snapshot_id = d.id
    WHERE d.data_date IS NOT NULL AND o.province_id IS NOT NULL
      AND o.province_id <> '' AND o.price > 0
    GROUP BY d.id, d.source_date, d.retrieved_at, d.data_date, o.province_id
  ),
  selected AS (
    SELECT DISTINCT ON (province_id) *
    FROM province_snapshots
    ORDER BY province_id, data_date DESC, historical_snapshot ASC,
             retrieved_at DESC, id DESC
  ),
  fresh AS (
    SELECT selected.* FROM selected CROSS JOIN event e
    WHERE data_date >= e.event_date - INTERVAL '1 month'
      AND data_date <= e.event_date
  ),
  valid_live_event AS (
    SELECT EXISTS (
      SELECT 1 FROM province_snapshots p CROSS JOIN event e
      WHERE p.id = e.id AND NOT p.historical_snapshot
        AND p.data_date <= e.event_date
    ) AS valid
  )
  SELECT
    EXISTS (SELECT 1 FROM event) AS event_exists,
    COALESCE((SELECT jsonb_agg(jsonb_build_object(
      'provinceId', province_id, 'price', ROUND(price, 4),
      'sourceDate', source_date, 'retrievedAt', retrieved_at,
      'observationCount', observation_count, 'provinceCount', 1,
      'updated', id = $1::BIGINT AND (SELECT valid FROM valid_live_event)
    ) ORDER BY province_id) FROM selected), '[]'::jsonb) AS provinces,
    (SELECT jsonb_build_object(
      'price', ROUND(AVG(price), 4),
      'sourceDate', (array_agg(source_date ORDER BY data_date, source_date))[1],
      'retrievedAt', MIN(retrieved_at),
      'dataDateFrom', MIN(data_date)::TEXT, 'dataDateTo', MAX(data_date)::TEXT,
      'retrievedAtFrom', MIN(retrieved_at), 'retrievedAtTo', MAX(retrieved_at),
      'observationCount', SUM(observation_count), 'provinceCount', COUNT(*),
      'updated', BOOL_OR(id = $1::BIGINT) AND (SELECT valid FROM valid_live_event)
    ) FROM fresh HAVING COUNT(*) > 0) AS national
`;

interface ReferenceRow {
  event_exists: boolean;
  provinces: Array<PriceReference & { provinceId: string; updated: boolean }>;
  national: (PriceReference & { updated: boolean }) | null;
}

/** Database ownership and lifecycle remain with the caller. */
export class PostgresPriceReferences {
  constructor(private readonly database: {
    query(text: string, values: string[]): Promise<{ rows: ReferenceRow[] }>;
  }) {}

  async references(event: DispatchEvent): Promise<AlertSnapshot> {
    const result = await this.database.query(REFERENCES_SQL, [event.snapshotId]);
    const row = result.rows[0];
    if (!row?.event_exists) throw new Error('Alert snapshot does not exist');
    const provinces: AlertSnapshot['provinces'] = Object.create(null);
    const updatedProvinceIds: string[] = [];
    for (const { provinceId, updated, ...reference } of row.provinces) {
      provinces[provinceId] = { ...reference, price: Number(reference.price) };
      if (updated) updatedProvinceIds.push(provinceId);
    }
    const national = row.national;
    let nationalReference: PriceReference | null = null;
    if (national) {
      const { updated: _updated, ...reference } = national;
      nationalReference = { ...reference, price: Number(reference.price) };
    }
    return {
      provinces,
      updatedProvinceIds,
      national: nationalReference,
      nationalUpdated: national?.updated ?? false,
    };
  }
}
