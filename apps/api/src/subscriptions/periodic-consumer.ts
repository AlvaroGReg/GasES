import { Inject, Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy, Optional } from '@nestjs/common';
import { Pool } from 'pg';
import { PriceDataService } from '../price-data.service';
import { migratePeriodicStore, PostgresPeriodicStore } from './periodic-store';
import { PeriodicScheduler, SummaryTransport } from './periodic-scheduler';

/**
 * A transport must be explicitly injected. There is deliberately no production
 * SMTP binding until the security/integration work is complete.
 */
@Injectable()
export class PeriodicConsumer implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(PeriodicConsumer.name);
  private pool: Pool | null = null;
  private scheduler: PeriodicScheduler | null = null;
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;

  constructor(private readonly prices: PriceDataService,
    @Optional() @Inject('PERIODIC_SUMMARY_TRANSPORT') private readonly transport?: SummaryTransport) {}

  async onApplicationBootstrap(): Promise<void> {
    if (!this.transport) return;
    if (!process.env.DATABASE_URL || !process.env.WEB_ORIGIN) throw new Error('Summary scheduler requires database and web origin');
    this.pool = new Pool({ connectionString: process.env.DATABASE_URL });
    await migratePeriodicStore(this.pool);
    this.scheduler = new PeriodicScheduler(new PostgresPeriodicStore(this.pool),
      { latest: (now) => this.prices.latestForSummary(now) },
      this.transport, process.env.WEB_ORIGIN);
    this.tick();
    this.timer = setInterval(() => this.tick(), 60_000);
    this.timer.unref();
  }

  private tick(): void {
    if (!this.scheduler || this.running) return;
    this.running = this.scheduler.run()
      .catch(() => this.logger.error('Periodic summary failed; inspect durable state before intervening.'))
      .finally(() => { this.running = null; });
  }

  async onModuleDestroy(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await this.running;
    await this.pool?.end();
  }
}
