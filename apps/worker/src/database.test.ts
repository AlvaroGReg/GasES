import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { ensureDatabaseSchema, persistGeoportalDataset } from '@gases/database';

test('persists only positive prices while preserving raw data and signed coordinates', async () => {
  const prices = ['1,234', '0', '-0,01', '', null, 'invalid', '0,0001'];
  const dataset = {
    ListaEESSPrecio: prices.map((price) => ({
      PrecioProducto: price,
      Latitud: '-1,5',
      'Longitud (WGS84)': '0',
    })),
  };
  const queries: { text: string; values?: any[] }[] = [];
  let released = false;
  const client = {
    async query(text: string, values?: any[]) {
      queries.push({ text, values });
      return { rows: text.includes('RETURNING id') ? [{ id: '1' }] : [] };
    },
    release() { released = true; },
  };

  assert.equal(await persistGeoportalDataset(
    { connect: async () => client }, new Date(), null, 'https://example.test', dataset,
  ), prices.length);
  assert.deepEqual(JSON.parse(queries[1].values![3]), dataset);
  const observations = queries.filter(({ text }) => text.includes('INSERT INTO station_observations'));
  assert.deepEqual(observations.map(({ values }) => values![13]), [
    '1.234', null, null, null, null, null, '0.0001',
  ]);
  for (const { values } of observations) {
    assert.equal(values![8], '-1.5');
    assert.equal(values![10], '0');
  }
  assert.equal(queries.at(-1)?.text, 'COMMIT');
  assert.ok(released);
});

test('schema initialization normalizes previously stored non-positive prices', async () => {
  let sql = '';
  await ensureDatabaseSchema({ query: async (text) => { sql = text; } });
  assert.match(sql, /UPDATE station_observations SET price = NULL WHERE price <= 0/);
});

test('only live snapshots with a valid provincial price enqueue in the same transaction', async () => {
  for (const [signalLiveIngestion, price, expected] of [
    [true, '1,2', true], [false, '1,2', false], [true, '0', false],
  ] as const) {
    const queries: string[] = [];
    const client = {
      async query(text: string) {
        queries.push(text);
        return { rows: text.includes('RETURNING id') ? [{ id: '1' }] : [] };
      },
      release() {},
    };
    await persistGeoportalDataset({ connect: async () => client }, new Date(), null, 'test',
      { ListaEESSPrecio: [{ PrecioProducto: price, IDProvincia: '01' }] }, { signalLiveIngestion });
    const signalIndex = queries.findIndex((sql) => sql.includes('INSERT INTO alert_dispatch_events'));
    assert.equal(signalIndex !== -1, expected);
    if (expected) assert.ok(signalIndex < queries.indexOf('COMMIT'));
  }
});

test('rolls back the snapshot when the live signal cannot be persisted', async () => {
  const queries: string[] = [];
  let released = false;
  const client = {
    async query(text: string) {
      queries.push(text);
      if (text.includes('INSERT INTO alert_dispatch_events')) throw new Error('outbox unavailable');
      return { rows: text.includes('RETURNING id') ? [{ id: '1' }] : [] };
    },
    release() { released = true; },
  };
  await assert.rejects(persistGeoportalDataset(
    { connect: async () => client }, new Date(), null, 'test',
    { ListaEESSPrecio: [{ PrecioProducto: '1,2', IDProvincia: '01' }] },
    { signalLiveIngestion: true },
  ), /outbox unavailable/);
  assert.equal(queries.at(-1), 'ROLLBACK');
  assert.ok(!queries.includes('COMMIT'));
  assert.ok(released);
});
