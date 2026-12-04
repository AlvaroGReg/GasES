import { qualifyingMessages } from '../alert-dispatch/core';
import { DispatchData, DispatchEvent, NotificationMessage, Subscription } from '../alert-dispatch/contracts';
import { DispatchStore } from '../alert-dispatch/store';
import { ConfirmationOutcome } from './confirmation-mail';
import { latestDuePeriod } from './periodic-schedule';
import { DuePeriod, PeriodicConfiguration, PeriodicScope } from './periodic-store';

type Reservation = { cancellationToken: string; snapshotIds: string[]; scopes: PeriodicScope[] };

export interface GroupedReservationStore {
  reserveAndSend(configuration: { id: string; email: string }, snapshots: string[], periods: DuePeriod[],
    now: Date, send: (reservation: Reservation) => Promise<ConfirmationOutcome>): Promise<unknown>;
}

/** A single run lock coordinates event consumption and independent periodic recovery. */
export class GroupedScheduler {
  constructor(
    private readonly events: Pick<DispatchStore, 'withExclusiveLock' | 'nextEvent' | 'finishEvent'>,
    private readonly data: DispatchData,
    private readonly periodic: { listActiveConfigurations(): Promise<PeriodicConfiguration[]> },
    private readonly reservations: GroupedReservationStore,
    private readonly send: (configuration: Subscription, alerts: NotificationMessage | null,
      reservation: Reservation, now: Date) => Promise<ConfirmationOutcome>,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  async run(): Promise<void> {
    await this.events.withExclusiveLock(async () => {
      const now = this.clock();
      if (!Number.isFinite(now.getTime())) throw new Error('Invalid scheduler clock');
      const subscriptions = await this.data.eligibleSubscriptions(now);
      const due = new Map<string, DuePeriod[]>();
      for (const configuration of await this.periodic.listActiveConfigurations()) {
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
        if (periods.length) due.set(configuration.id, periods);
      }

      const processEvent = async (event: DispatchEvent, includeSummaries = false) => {
        if (!this.isFresh(event) || !await this.data.validLiveEvent(event)) {
          await this.events.finishEvent(event.snapshotId, 'expired');
          return;
        }
        const references = await this.data.references(event);
        const messages = qualifyingMessages(subscriptions, references, event, this.clock());
        const results = await Promise.allSettled(subscriptions.map(async configuration => {
          const message = messages.find(item => item.alerts[0]?.subscriptionId === configuration.id);
          const alert = message && this.isFresh(event) ? message : null;
          const periods = includeSummaries ? due.get(configuration.id) ?? [] : [];
          if (!alert && !periods.length) return;
          await this.reservations.reserveAndSend(configuration, alert ? [event.snapshotId] : [], periods, this.clock(),
            reservation => {
              const eligibleAlert = !!alert && reservation.snapshotIds.length > 0 && this.isFresh(event) &&
                qualifyingMessages([configuration], references, event, this.clock()).length > 0;
              if (!eligibleAlert && !reservation.scopes.length) return Promise.resolve('rejected');
              return this.send(configuration, eligibleAlert ? alert : null, reservation, this.clock());
            });
          // A subsequent attempt rechecks the durable high-water mark under the email lock.
          if (includeSummaries) due.delete(configuration.id);
        }));
        const failure = results.find(result => result.status === 'rejected');
        if (failure?.status === 'rejected') throw failure.reason;
        await this.events.finishEvent(event.snapshotId, this.isFresh(event) ? 'complete' : 'expired');
      };

      // Give the oldest event one opportunity to group with due summaries, but
      // never drain the event queue before attempting the remaining summaries.
      // On failure leave the event pending; durable reservations prevent replay.
      let firstError: unknown;
      let firstFailed = false;
      try {
        const event = await this.events.nextEvent();
        if (event) await processEvent(event, true);
      } catch (error) {
        firstFailed = true;
        firstError = error;
      }

      const summaries = await Promise.allSettled(subscriptions.map(async configuration => {
        const periods = due.get(configuration.id);
        if (!periods?.length) return;
        await this.reservations.reserveAndSend(configuration, [], periods, this.clock(),
          reservation => this.send(configuration, null, reservation, now));
      }));
      const summaryError = summaries.find(result => result.status === 'rejected');
      if (firstFailed) throw firstError;
      if (summaryError?.status === 'rejected') throw summaryError.reason;

      // Yield at the next UTC day so a continuously replenished queue cannot
      // prevent the next run from discovering newly due summary periods.
      const day = now.toISOString().slice(0, 10);
      while (this.clock().toISOString().slice(0, 10) === day) {
        const event = await this.events.nextEvent();
        if (!event) break;
        await processEvent(event);
      }
    });
  }

  private isFresh(event: DispatchEvent): boolean {
    const age = this.clock().getTime() - event.createdAt.getTime();
    return Number.isFinite(age) && age >= 0 && age <= 48 * 60 * 60 * 1000;
  }
}
