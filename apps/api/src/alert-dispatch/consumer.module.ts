import { Injectable, Module, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ensureDatabaseSchema } from '@gases/database';
import { Pool } from 'pg';

// The events table belongs to the shared ingestion schema; do not recreate it.
export const DISPATCH_RESERVATIONS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS alert_dispatch_reservations (
    snapshot_id BIGINT NOT NULL REFERENCES alert_dispatch_events(snapshot_id),
    configuration_id BIGINT NOT NULL,
    PRIMARY KEY (snapshot_id, configuration_id)
  );
`;

@Injectable()
export class AlertDispatchConsumer implements OnModuleInit, OnModuleDestroy {
  private pool: Pool | null = null;

  async onModuleInit(): Promise<void> {
    if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL must be set for the API.');
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    this.pool = pool;
    try {
      await ensureDatabaseSchema(pool);
      await pool.query(DISPATCH_RESERVATIONS_SCHEMA);
    } catch (error) {
      await pool.end();
      this.pool = null;
      throw error;
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.pool?.end();
  }
}

@Module({ providers: [AlertDispatchConsumer] })
export class AlertDispatchConsumerModule {}
