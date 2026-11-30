import { AlertSnapshot, DispatchData, MailTransport, NotificationMessage, Subscription } from './contracts';
import { DispatchStore } from './store';

const MAX_AGE_MS = 48 * 60 * 60 * 1000;

export function qualifyingMessages(subscriptions: Subscription[], references: AlertSnapshot): NotificationMessage[] {
  const messages = new Map<string, NotificationMessage>();
  const updated = new Set(references.updatedProvinceIds);
  for (const subscription of subscriptions) {
    const national = references.national;
    const provincial = references.provinces[subscription.provinceId] ?? null;
    const qualifies = (references.nationalUpdated && national !== null && national.price <= subscription.targetPrice)
      || (updated.has(subscription.provinceId) && provincial !== null && provincial.price <= subscription.targetPrice);
    if (!qualifies) continue;
    const message = messages.get(subscription.email) ?? { email: subscription.email, alerts: [] };
    message.alerts.push({
      subscriptionId: subscription.id,
      provinceId: subscription.provinceId,
      targetPrice: subscription.targetPrice,
      national,
      provincial,
    });
    messages.set(subscription.email, message);
  }
  return [...messages.values()];
}

export class AlertDispatcher {
  constructor(
    private readonly store: DispatchStore,
    private readonly data: DispatchData,
    private readonly mail: MailTransport,
    private readonly config: { enabled: boolean; verifiedSourceTimeZone: string | null } = {
      enabled: false,
      verifiedSourceTimeZone: null,
    },
    private readonly clock: () => Date = () => new Date(),
  ) {}

  async run(): Promise<void> {
    if (!this.config.enabled || !this.config.verifiedSourceTimeZone) return;
    const zone = this.config.verifiedSourceTimeZone;
    // Reject invalid configuration, rather than quietly falling back to UTC.
    new Intl.DateTimeFormat('en', { timeZone: zone });
    await this.store.withExclusiveLock(async () => {
      for (;;) {
        const event = await this.store.nextEvent();
        if (!event) break;
        const now = this.clock();
        const sourceInstant = await this.data.validatedSourceInstant(event, zone);
        const age = sourceInstant === null ? NaN : now.getTime() - sourceInstant.getTime();
        if (!Number.isFinite(age) || age < 0 || age > MAX_AGE_MS) {
          await this.store.finishEvent(event.snapshotId, 'expired');
          continue;
        }
        const subscriptions = await this.data.eligibleSubscriptions(now);
        const references = await this.data.references(event);
        let expired = false;
        for (const message of qualifyingMessages(subscriptions, references)) {
          // A long dispatch run must not send a message after its source expires.
          const currentAge = this.clock().getTime() - sourceInstant!.getTime();
          if (!Number.isFinite(currentAge) || currentAge < 0 || currentAge > MAX_AGE_MS) {
            expired = true;
            break;
          }
          // Reservation is committed before SMTP. A crash or exception leaves an
          // unresolved attempt and blocks this address until manual review.
          const attemptId = await this.store.reserve(event.snapshotId, message, this.clock());
          if (attemptId === null) continue;
          let outcome: 'accepted' | 'rejected' | 'uncertain' = 'uncertain';
          try {
            outcome = await this.mail.send(message);
          } catch {
            // Treat every unclassified error as possibly accepted.
          }
          await this.store.finishAttempt(attemptId, outcome, this.clock());
        }
        await this.store.finishEvent(event.snapshotId, expired ? 'expired' : 'complete');
      }
    });
  }
}
