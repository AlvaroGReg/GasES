import { DispatchData, DispatchEvent, Subscription } from './contracts';
import { PostgresPriceReferences } from './price-references';

// The connection and its lifecycle belong to the caller.
interface Database {
  query(text: string, values: any[]): Promise<{ rows: any[] }>;
}

const LIVE_URL = 'https://sedeaplicaciones.minetur.gob.es/ServiciosRESTCarburantes/PreciosCarburantes/EstacionesTerrestres/FiltroProducto/7';

// Validate the source wall clock as a calendar value, without assigning a zone.
function validSourceDate(value: string): boolean {
  const match = /^(\d{2})\/(\d{2})\/(\d{4}) (\d{1,2}):(\d{2}):(\d{2})$/.exec(value);
  if (!match) return false;
  const [, d, m, y, h, min, s] = match;
  const year = +y, month = +m, day = +d;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return year > 0 && month >= 1 && month <= 12 && day >= 1 && day <= days[month - 1] &&
    +h <= 23 && +min <= 59 && +s <= 59;
}

export class PostgresDispatchData implements DispatchData {
  private readonly priceReferences: PostgresPriceReferences;

  constructor(private readonly database: Database) {
    this.priceReferences = new PostgresPriceReferences(database);
  }

  async eligibleSubscriptions(_now: Date): Promise<Subscription[]> {
    const result = await this.database.query(`
      SELECT s.id::text, s.email, s.confirmed_at, s.national, s.provincial
      FROM subscription_configurations s
      WHERE s.status = 'active' AND s.confirmed_at IS NOT NULL
      ORDER BY s.email, s.id
    `, []);
    return result.rows.map(row => ({
      id: row.id, email: row.email, confirmedAt: new Date(row.confirmed_at),
      national: row.national, provincial: row.provincial,
    }));
  }

  references(event: DispatchEvent) {
    return this.priceReferences.references(event);
  }

  async validLiveEvent(event: DispatchEvent): Promise<boolean> {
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
    return !!row && row.source_url === LIVE_URL && row.result === 'OK' && row.stations_array === true &&
      row.has_valid_price === true && typeof row.source_date === 'string' &&
      row.source_date === row.payload_date && !/ 0{1,2}:00:00$/.test(row.source_date) &&
      validSourceDate(row.source_date);
  }
}
