import { AlertSnapshot, DispatchEvent, NotificationMessage, Subscription } from './contracts';
import { isEligibleSourceDate } from '../subscriptions/eligible-provinces';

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
