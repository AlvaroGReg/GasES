import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { Pool } from 'pg';
import { pruneResolvedAttempts } from './attempt-retention';

test('retention is transactional and releases its connection', async () => {
  const queries: string[] = [];
  let released: boolean | undefined;
  const pool = { connect: async () => ({
    query: async (sql: string) => { queries.push(sql); },
    release: (destroy: boolean) => { released = destroy; },
  }) } as unknown as Pool;
  await pruneResolvedAttempts(pool);
  assert.equal(queries[0], 'BEGIN');
  assert.match(queries[1], /outcome IN \('accepted', 'rejected'\)/);
  assert.match(queries[2], /alert_dispatch_reservations/);
  assert.equal(queries[3], 'COMMIT');
  assert.equal(released, false);
});

test('retention rolls back and destroys connection when rollback fails', async () => {
  const queries: string[] = [];
  let released: boolean | undefined;
  const pool = { connect: async () => ({
    query: async (sql: string) => {
      queries.push(sql);
      if (sql !== 'BEGIN') throw new Error(sql === 'ROLLBACK' ? 'rollback' : 'delete');
    },
    release: (destroy: boolean) => { released = destroy; },
  }) } as unknown as Pool;
  await assert.rejects(pruneResolvedAttempts(pool), /delete/);
  assert.equal(queries.at(-1), 'ROLLBACK');
  assert.equal(released, true);
});
