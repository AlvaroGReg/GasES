import { ConfirmationOutcome } from './confirmation-mail';
import { renderSummary, SummaryReferences } from './periodic-message';
import { latestDuePeriod } from './periodic-schedule';
import { DuePeriod, PeriodicConfiguration, PeriodicScope, PeriodicSendResult } from './periodic-store';

export interface SummaryStore {
  withSchedulerLock<T>(run: () => Promise<T>): Promise<T | null>;
  listActiveConfigurations(): Promise<PeriodicConfiguration[]>;
  reserveAndSend(configuration: Pick<PeriodicConfiguration, 'id' | 'email'>, periods: DuePeriod[],
    send: (reservation: { cancellationToken: string; scopes: PeriodicScope[] }) => Promise<ConfirmationOutcome>): Promise<PeriodicSendResult>;
}
export interface SummaryTransport {
  send(message: { to: string; subject: string; text: string }): Promise<ConfirmationOutcome>;
}

/** Runs on startup and at regular intervals; period identities prevent replays. */
export class PeriodicScheduler {
  private readonly base: URL;
  constructor(
    private readonly store: SummaryStore,
    private readonly references: { latest(now: Date): Promise<SummaryReferences> },
    private readonly transport: SummaryTransport,
    frontendBaseUrl: string,
    private readonly clock: () => Date = () => new Date(),
  ) {
    this.base = new URL(frontendBaseUrl);
    if (this.base.username || this.base.password || this.base.search || this.base.hash ||
      (this.base.protocol !== 'https:' && !(process.env.NODE_ENV !== 'production' && this.base.protocol === 'http:' &&
        ['localhost', '127.0.0.1', '[::1]'].includes(this.base.hostname)))) {
      throw new Error('Invalid frontend base URL');
    }
  }

  async run(): Promise<void> {
    await this.store.withSchedulerLock(async () => {
      const now = this.clock();
      if (!Number.isFinite(now.getTime())) throw new Error('Invalid scheduler clock');
      const configurations = await this.store.listActiveConfigurations();
      let references: SummaryReferences | undefined;
      for (const configuration of configurations) {
        const periods: DuePeriod[] = [];
        for (const scope of ['national', 'provincial'] as const) {
          const preference = configuration[scope];
          if (!preference || preference.mode !== 'periodic') continue;
          const date = latestDuePeriod(configuration.confirmedAt, preference.frequency, now);
          if (!date) continue;
          const period = date.toISOString().slice(0, 10);
          if (!configuration.lastAttempted[scope] || configuration.lastAttempted[scope]! < period) {
            periods.push({ scope, frequency: preference.frequency, period });
          }
        }
        if (!periods.length) continue;
        references ??= await this.references.latest(now);
        const current = references;
        await this.store.reserveAndSend(configuration, periods, async ({ cancellationToken, scopes }) => {
          const url = new URL(this.base);
          url.hash = `/cancelar#token=${encodeURIComponent(cancellationToken)}`;
          const rendered = renderSummary(current, configuration.provincial?.provinceId ?? null, scopes, url.toString(), now);
          return this.transport.send({ to: configuration.email, ...rendered });
        });
      }
    });
  }
}
