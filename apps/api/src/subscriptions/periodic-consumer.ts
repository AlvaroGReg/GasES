import { Inject, Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy, Optional } from '@nestjs/common';
import { Pool } from 'pg';
import { PriceDataService } from '../price-data.service';
import { migratePeriodicStore, PostgresPeriodicStore } from './periodic-store';
import { ConfirmationOutcome } from './confirmation-mail';
import { PostgresDispatchStore } from '../alert-dispatch/store';
import { PostgresDispatchData } from '../alert-dispatch/data';
import { GroupedScheduler } from './grouped-scheduler';
import { PostgresGroupedStore } from './grouped-store';
import { renderGroupedMessage } from './grouped-message';

/**
 * A transport must be explicitly injected. There is deliberately no production
 * SMTP binding until the security/integration work is complete.
 */
@Injectable()
export class PeriodicConsumer implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(PeriodicConsumer.name);
  private pool: Pool | null = null;
  private scheduler: GroupedScheduler | null = null;
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;

  constructor(private readonly prices: PriceDataService,
    @Optional() @Inject('GROUPED_PRICE_TRANSPORT') private readonly transport?: {
      send(message: { to: string; subject: string; text: string }): Promise<ConfirmationOutcome>;
    }) {}

  async onApplicationBootstrap(): Promise<void> {
    if (!this.transport) return;
    if (!process.env.DATABASE_URL || !process.env.WEB_ORIGIN) throw new Error('Summary scheduler requires database and web origin');
    const base = new URL(process.env.WEB_ORIGIN);
    if (base.username || base.password || base.search || base.hash ||
      (base.protocol !== 'https:' && !(process.env.NODE_ENV !== 'production' && base.protocol === 'http:' &&
        ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname)))) {
      throw new Error('Invalid frontend base URL');
    }
    this.pool = new Pool({ connectionString: process.env.DATABASE_URL });
    await migratePeriodicStore(this.pool);
    const transport = this.transport;
    this.scheduler = new GroupedScheduler(new PostgresDispatchStore(this.pool),
      new PostgresDispatchData(this.pool), new PostgresPeriodicStore(this.pool),
      new PostgresGroupedStore(this.pool), async (configuration, alerts, reservation, now) => {
        const url = new URL(base);
        url.hash = `/cancelar#token=${encodeURIComponent(reservation.cancellationToken)}`;
        const references = await this.prices.latestForSummary(now);
        return transport.send(renderGroupedMessage({
          email: configuration.email, alerts: alerts?.alerts, summaryScopes: reservation.scopes,
          references, provinceId: configuration.provincial?.provinceId ?? null,
          cancellationUrl: url.toString(), now,
        }));
      });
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
