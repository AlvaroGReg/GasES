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

      for (;;) {
        const event = await this.events.nextEvent();
        if (!event) break;
        if (!this.isFresh(event) || !await this.data.validLiveEvent(event)) {
          await this.events.finishEvent(event.snapshotId, 'expired');
          continue;
        }
        const references = await this.data.references(event);
        const messages = qualifyingMessages(subscriptions, references, event, this.clock());
        for (const message of messages) {
          const configuration = subscriptions.find(item => item.id === message.alerts[0]?.subscriptionId);
          if (!configuration || !this.isFresh(event)) continue;
          const periods = due.get(configuration.id) ?? [];
          await this.reservations.reserveAndSend(configuration, [event.snapshotId], periods, this.clock(),
            reservation => {
              const eligibleAlert = reservation.snapshotIds.length > 0 && this.isFresh(event) &&
                qualifyingMessages([configuration], references, event, this.clock()).length > 0;
              if (!eligibleAlert && !reservation.scopes.length) return Promise.resolve('rejected');
              return this.send(configuration, eligibleAlert ? message : null, reservation, this.clock());
            });
          // A subsequent attempt rechecks the durable high-water mark under the email lock.
          due.delete(configuration.id);
        }
        await this.events.finishEvent(event.snapshotId, this.isFresh(event) ? 'complete' : 'expired');
      }

      for (const configuration of subscriptions) {
        const periods = due.get(configuration.id);
        if (!periods?.length) continue;
        await this.reservations.reserveAndSend(configuration, [], periods, this.clock(),
          reservation => this.send(configuration, null, reservation, now));
      }
    });
  }

  private isFresh(event: DispatchEvent): boolean {
    const age = this.clock().getTime() - event.createdAt.getTime();
    return Number.isFinite(age) && age >= 0 && age <= 48 * 60 * 60 * 1000;
  }
}
