import { Injectable, Logger, Module, OnApplicationBootstrap, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ensureDatabaseSchema } from '@gases/database';
import { Pool } from 'pg';
import { createIonosSmtpAdapter, readIonosSmtpConfig } from '../smtp/ionos-smtp';
import { AlertDispatcher } from './core';
import { PostgresDispatchData } from './data';
import { IonosNotificationAdapter } from './ionos-notification';
import { PostgresDispatchStore } from './store';

// The events table belongs to the shared ingestion schema; do not recreate it.
export const DISPATCH_ATTEMPTS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS alert_dispatch_attempts (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    snapshot_id BIGINT NOT NULL REFERENCES alert_dispatch_events(snapshot_id),
    email TEXT NOT NULL,
    message JSONB NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('reserved', 'accepted', 'rejected', 'uncertain')),
    created_at TIMESTAMPTZ NOT NULL,
    finished_at TIMESTAMPTZ,
    UNIQUE (snapshot_id, email)
  );
  -- The ledger survives attempt retention/purging. No FK to configurations:
  -- subscription migrations and this disabled consumer may initialize in either order.
  CREATE TABLE IF NOT EXISTS alert_dispatch_reservations (
    snapshot_id BIGINT NOT NULL REFERENCES alert_dispatch_events(snapshot_id),
    configuration_id BIGINT NOT NULL,
    PRIMARY KEY (snapshot_id, configuration_id)
  );
  CREATE INDEX IF NOT EXISTS alert_dispatch_attempts_email_idx
    ON alert_dispatch_attempts (email, status, finished_at);
  CREATE UNIQUE INDEX IF NOT EXISTS alert_dispatch_attempts_unresolved_email_idx
    ON alert_dispatch_attempts (email) WHERE status IN ('reserved', 'uncertain');
`;

export function dispatchConfiguration(env: NodeJS.ProcessEnv): { enabled: false } | { enabled: true } {
  if (env.ALERT_DISPATCH_ENABLED !== 'true') return { enabled: false };
  throw new Error('Legacy alert dispatch is incompatible with the subscription design and cannot be enabled.');
}

@Injectable()
export class AlertDispatchConsumer implements OnModuleInit, OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(AlertDispatchConsumer.name);
  private pool: Pool | null = null;
  private dispatcher: AlertDispatcher | null = null;
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;

  async onModuleInit(): Promise<void> {
    const config = dispatchConfiguration(process.env);
    if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL must be set for the API.');
    // Validate credentials before constructing the transport; disabled mode never reads them.
    const smtpConfig = config.enabled ? readIonosSmtpConfig(process.env) : null;
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    this.pool = pool;
    try {
      await ensureDatabaseSchema(pool);
      await pool.query(DISPATCH_ATTEMPTS_SCHEMA);
      if (config.enabled && smtpConfig) {
        this.dispatcher = new AlertDispatcher(
          new PostgresDispatchStore(pool), new PostgresDispatchData(pool),
          new IonosNotificationAdapter(createIonosSmtpAdapter(smtpConfig)),
          { enabled: true },
        );
      }
    } catch (error) {
      await pool.end();
      this.pool = null;
      throw error;
    }
  }

  onApplicationBootstrap(): void {
    if (!this.dispatcher) return;
    this.tick();
    this.timer = setInterval(() => this.tick(), 60_000);
    this.timer.unref();
  }

  private tick(): void {
    if (!this.dispatcher || this.running) return;
    this.running = this.dispatcher.run()
      .catch(() => {
        this.logger.error('Alert dispatch failed; inspect persistent state before intervening.');
      })
      .finally(() => { this.running = null; });
  }

  async onModuleDestroy(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await this.running;
    await this.pool?.end();
  }
}

@Module({ providers: [AlertDispatchConsumer] })
export class AlertDispatchConsumerModule {}
