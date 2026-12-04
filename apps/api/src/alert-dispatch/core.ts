import { AlertSnapshot, DispatchData, DispatchEvent, MailTransport, NotificationMessage, Subscription } from './contracts';
import { Logger } from '@nestjs/common';
import { DispatchStore } from './store';
import { isEligibleSourceDate } from '../subscriptions/eligible-provinces';

const MAX_AGE_MS = 48 * 60 * 60 * 1000;

export function qualifyingMessages(subscriptions: Subscription[], references: AlertSnapshot, event: DispatchEvent, now: Date): NotificationMessage[] {
  const messages = new Map<string, NotificationMessage>();
  const updated = new Set(references.updatedProvinceIds);
  for (const subscription of subscriptions) {
    const national = references.national;
    if (!(event.retrievedAt.getTime() > subscription.confirmedAt.getTime()) ||
        !(event.createdAt.getTime() > subscription.confirmedAt.getTime())) continue;
    const provinceId = subscription.provincial?.provinceId ?? null;
    const provincial = provinceId === null ? null : references.provinces[provinceId] ?? null;
    const nationalTarget = subscription.national?.mode === 'threshold' && references.nationalUpdated &&
      national !== null && Number.isFinite(national.price) && national.price > 0 &&
      national.price <= Number(subscription.national.targetPrice) ? subscription.national.targetPrice : null;
    const provincialTarget = subscription.provincial?.mode === 'threshold' && provinceId !== null &&
      updated.has(provinceId) && provincial !== null && Number.isFinite(provincial.price) &&
      provincial.price > 0 && isEligibleSourceDate(provincial.sourceDate, now) &&
      provincial.price <= Number(subscription.provincial.targetPrice) ? subscription.provincial.targetPrice : null;
    if (nationalTarget === null && provincialTarget === null) continue;
    const message = messages.get(subscription.email) ?? { email: subscription.email, alerts: [] };
    message.alerts.push({
      subscriptionId: subscription.id,
      provinceId,
      nationalTarget,
      provincialTarget,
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
    private readonly config: { enabled: boolean } = { enabled: false },
    private readonly clock: () => Date = () => new Date(),
  ) {}

  async run(): Promise<void> {
    if (!this.config.enabled) return;
    await this.store.withExclusiveLock(async () => {
      for (;;) {
        const event = await this.store.nextEvent();
        if (!event) break;
        const now = this.clock();
        const age = now.getTime() - event.createdAt.getTime();
        if (!Number.isFinite(age) || age < 0 || age > MAX_AGE_MS || !await this.data.validLiveEvent(event)) {
          await this.store.finishEvent(event.snapshotId, 'expired');
          continue;
        }
        const subscriptions = await this.data.eligibleSubscriptions(now);
        const references = await this.data.references(event);
        let expired = false;
        for (const message of qualifyingMessages(subscriptions, references, event, now)) {
          // A long run must not send after the signal expires.
          const currentAge = this.clock().getTime() - event.createdAt.getTime();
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
            const result = await this.mail.send(message);
            if (result === 'accepted' || result === 'rejected') outcome = result;
          } catch {
            // Treat every unclassified error as possibly accepted.
          }
          await this.store.finishAttempt(attemptId, outcome, this.clock());
          if (outcome !== 'accepted') Logger.warn(`Alert mail ${outcome}; inspect durable state.`, 'SubscriptionMail');
        }
        await this.store.finishEvent(event.snapshotId, expired ? 'expired' : 'complete');
      }
    });
  }
}
