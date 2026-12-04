import { PROVINCE_SNAPSHOTS } from '../price-data.service';

export interface EligibleProvince {
  provinceId: string;
  province: string | null;
  sourceDate: string;
  observationCount: number;
}

interface ProvinceRow {
  provinceId: string;
  province: string | null;
  sourceDate: string;
  observationCount: number;
}

// Apply eligibility only after selecting the latest reference, so a future
// reference cannot fall back to an older snapshot.
const LATEST_PROVINCES_SQL = `
  WITH province_snapshots AS (${PROVINCE_SNAPSHOTS}),
  selected AS (
    SELECT DISTINCT ON (province_id) *
    FROM province_snapshots
    ORDER BY province_id, data_date DESC, historical_snapshot ASC,
             retrieved_at DESC, snapshot_id DESC
  )
  SELECT province_id AS "provinceId", province, source_date AS "sourceDate",
         observation_count AS "observationCount"
  FROM selected ORDER BY province, province_id
`;

function sourceCalendarDay(sourceDate: string): number | null {
  const local = /^(\d{2})([-/])(\d{2})\2(\d{4})(?:$|[ T])/.exec(sourceDate);
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:$|[ T])/.exec(sourceDate);
  if (!local && !iso) return null;
  const year = Number(local ? local[4] : iso![1]);
  const month = Number(local ? local[3] : iso![2]);
  const day = Number(local ? local[1] : iso![3]);
  const date = new Date(0);
  date.setUTCHours(0, 0, 0, 0);
  date.setUTCFullYear(year, month - 1, day);
  if (year < 1 || date.getUTCFullYear() !== year ||
      date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return date.getTime();
}

export function isEligibleSourceDate(sourceDate: string, now: Date): boolean {
  if (!Number.isFinite(now.getTime())) return false;
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const day = sourceCalendarDay(sourceDate);
  return day !== null && day <= today && day > today - 30 * 86_400_000;
}

/** Errors propagate so the caller can fail closed with HTTP 503. */
export async function getEligibleProvinces(
  database: { query(text: string): Promise<{ rows: ProvinceRow[] }> },
  clock: () => Date = () => new Date(),
): Promise<{ provinces: EligibleProvince[] }> {
  const now = clock();
  if (!Number.isFinite(now.getTime())) throw new Error('Invalid eligibility clock');
  const result = await database.query(LATEST_PROVINCES_SQL);
  return {
    provinces: result.rows.filter((row) => isEligibleSourceDate(row.sourceDate, now)),
  };
}
