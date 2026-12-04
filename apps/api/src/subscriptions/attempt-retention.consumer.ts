import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { Pool } from 'pg';
import { pruneResolvedAttempts } from './attempt-retention';

/** Runs independently of SMTP and ingestion, including when dispatch is disabled. */
@Injectable()
export class AttemptRetentionConsumer implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(AttemptRetentionConsumer.name);
  private pool: Pool | null = null;
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;

  onApplicationBootstrap(): void {
    if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL must be set for the API.');
    this.pool = new Pool({ connectionString: process.env.DATABASE_URL });
    this.tick();
    this.timer = setInterval(() => this.tick(), 24 * 60 * 60 * 1000);
    this.timer.unref();
  }

  private tick(): void {
    if (!this.pool || this.running) return;
    this.running = pruneResolvedAttempts(this.pool)
      .catch(() => this.logger.error('Attempt retention cleanup failed; it will be retried.'))
      .finally(() => { this.running = null; });
  }

  async onModuleDestroy(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await this.running;
    await this.pool?.end();
  }
}
