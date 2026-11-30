import { DispatchData, DispatchEvent, Subscription } from './contracts';
import { PostgresPriceReferences } from './price-references';

// The connection and its lifecycle belong to the caller.
interface Database {
  query(text: string, values: any[]): Promise<{ rows: any[] }>;
}

const LIVE_URL = 'https://sedeaplicaciones.minetur.gob.es/ServiciosRESTCarburantes/PreciosCarburantes/EstacionesTerrestres/FiltroProducto/7';

/** Parse a Geoportal wall clock only when it identifies exactly one instant. */
export function sourceInstant(value: string, timeZone: string): Date | null {
  const match = /^(\d{2})\/(\d{2})\/(\d{4}) (\d{1,2}):(\d{2}):(\d{2})$/.exec(value);
  if (!match) return null;
  const [, d, m, y, h, min, s] = match;
  const parts = [+y, +m, +d, +h, +min, +s];
  // Data before the start of the backfill is not eligible for dispatch.
  if (parts[0] < 2026) return null;
  const wall = Date.UTC(parts[0], parts[1] - 1, parts[2], parts[3], parts[4], parts[5]);
  const date = new Date(wall);
  if (date.getUTCFullYear() !== parts[0] || date.getUTCMonth() + 1 !== parts[1] ||
      date.getUTCDate() !== parts[2] || date.getUTCHours() !== parts[3] ||
      date.getUTCMinutes() !== parts[4] || date.getUTCSeconds() !== parts[5]) return null;
  let formatter: Intl.DateTimeFormat;
  try {
    // Do not accept fixed-offset identifiers or the host's default zone.
    if (!timeZone || /^[+-]/.test(timeZone)) return null;
    formatter = new Intl.DateTimeFormat('en-GB', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    });
  } catch {
    return null;
  }
  const offsets = new Set<number>();
  // Discover offsets on both sides of nearby transitions, then round-trip each.
  const localAt = (instant: number): number => {
    const p = Object.fromEntries(formatter.formatToParts(new Date(instant)).map(x => [x.type, x.value]));
    return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  };
  for (let delta = -72; delta <= 72; delta++) {
    const instant = wall + delta * 3600000;
    offsets.add(localAt(instant) - instant);
  }
  const candidates = [...offsets].map(offset => wall - offset).filter(instant => localAt(instant) === wall);
  return candidates.length === 1 ? new Date(candidates[0]) : null;
}

export class PostgresDispatchData implements DispatchData {
  private readonly priceReferences: PostgresPriceReferences;

  constructor(private readonly database: Database) {
    this.priceReferences = new PostgresPriceReferences(database);
  }

  async eligibleSubscriptions(now: Date): Promise<Subscription[]> {
    const result = await this.database.query(`
      SELECT s.id::text, lower(trim(s.email)) AS email, s.province_id, s.target_price
      FROM subscriptions s
      WHERE s.cancelled_at IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM alert_dispatch_attempts a
          WHERE lower(trim(a.email)) = lower(trim(s.email))
            AND (a.status IN ('reserved', 'uncertain')
              OR (a.status = 'accepted' AND a.finished_at > $1::timestamptz - interval '7 days'))
        )
      ORDER BY lower(trim(s.email)), s.id
    `, [now]);
    return result.rows.map(row => ({
      id: row.id, email: row.email, provinceId: row.province_id,
      targetPrice: Number(row.target_price),
    }));
  }

  references(event: DispatchEvent) {
    return this.priceReferences.references(event);
  }

  async validatedSourceInstant(event: DispatchEvent, verifiedSourceTimeZone: string): Promise<Date | null> {
    const result = await this.database.query(`
      SELECT s.source_date, s.source_url, s.payload->>'Fecha' AS payload_date,
        s.payload->>'ResultadoConsulta' AS result,
        jsonb_typeof(s.payload->'ListaEESSPrecio') = 'array' AS stations_array,
        EXISTS (SELECT 1 FROM station_observations o
          WHERE o.snapshot_id = s.id AND o.price > 0
            AND o.province_id IS NOT NULL AND o.province_id <> '') AS has_valid_price
      FROM geoportal_snapshots s WHERE s.id = $1::bigint
    `, [event.snapshotId]);
    const row = result.rows[0];
    if (!row || row.source_url !== LIVE_URL || row.result !== 'OK' || !row.stations_array ||
        !row.has_valid_price || typeof row.source_date !== 'string' ||
        row.source_date !== row.payload_date || / 0{1,2}:00:00$/.test(row.source_date)) return null;
    return sourceInstant(row.source_date, verifiedSourceTimeZone);
  }
}
